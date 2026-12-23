/**
 * MESHWORK authentication, sessions, RBAC and tenant isolation.
 *
 * - Email/password accounts with scrypt hashing
 * - HttpOnly session cookies persisted in PostgreSQL (JSON fallback locally)
 * - Organization memberships + roles (Owner, Procurement Admin, Human Supervisor,
 *   Security Officer, Viewer) and tenant context via AsyncLocalStorage
 * - Demo login (POST /api/v1/auth/demo) is available only when
 *   ALLOW_DEMO_LOGIN !== 'false'
 * - OIDC SSO endpoints live in sso.ts
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import { isPgEnabled, query } from './db';
import {
  DEFAULT_TENANT_ID,
  createTenantState,
  findApiKeyByHash,
  loadState,
  runWithContext,
  saveState,
} from './store';

export const SESSION_COOKIE = 'mw_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DATA_DIR = path.resolve(process.cwd(), '.data');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');

export type Role = 'Owner' | 'Procurement Admin' | 'Human Supervisor' | 'Security Officer' | 'Viewer';
export const ROLES: Role[] = ['Owner', 'Procurement Admin', 'Human Supervisor', 'Security Officer', 'Viewer'];

export interface AuthErrorShape extends Error {
  status?: number;
  code?: string;
}

export class AuthError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'AUTH_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  createdAt: string;
}

export interface AuthTenant {
  id: string;
  name: string;
  plan: string;
  billingEmail: string;
  createdAt: string;
}

export interface AuthMembership {
  userId: string;
  tenantId: string;
  role: Role;
  department: string;
  approvalLimitUsd: number;
}

export interface AuthContext {
  authType: 'session';
  user: AuthUser;
  tenant: AuthTenant;
  role: Role;
  membership: AuthMembership;
  sessionHash: string;
}

export interface ApiKeyContext {
  authType: 'apiKey';
  tenantId: string;
  keyId: string;
  keyName: string;
  scopes: string[];
}

export interface RequestAuth {
  user?: AuthUser;
  tenantId: string;
  tenantName?: string;
  role: Role | 'API Key';
  authType: 'session' | 'apiKey';
  email?: string;
  apiKeyId?: string;
  apiKeyName?: string;
  scopes?: string[];
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: RequestAuth;
    }
  }
}

// ---------- password hashing ----------

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(password, parts[1], expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// ---------- JSON fallback store ----------

interface LocalAuthData {
  users: Array<AuthUser & { password_hash: string | null }>;
  tenants: AuthTenant[];
  memberships: AuthMembership[];
  sessions: Array<{ tokenHash: string; userId: string; tenantId: string; expiresAt: string; createdAt: string; userAgent?: string }>;
  oidcStates: Array<{ state: string; nonce: string; codeVerifier: string; redirectTo: string; createdAt: string }>;
}

let localAuth: LocalAuthData | null = null;

function loadLocalAuth(): LocalAuthData {
  if (localAuth) return localAuth;
  try {
    if (fs.existsSync(AUTH_FILE)) {
      localAuth = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf-8')) as LocalAuthData;
    } else {
      localAuth = { users: [], tenants: [], memberships: [], sessions: [], oidcStates: [] };
    }
  } catch {
    localAuth = { users: [], tenants: [], memberships: [], sessions: [], oidcStates: [] };
  }
  return localAuth;
}

function saveLocalAuth(): void {
  if (!localAuth) return;
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${AUTH_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(localAuth, null, 2), 'utf-8');
  fs.renameSync(tmp, AUTH_FILE);
}

// ---------- repository primitives ----------

function newId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(5).toString('hex')}`;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function findUserByEmail(email: string): Promise<(AuthUser & { password_hash: string | null }) | null> {
  const normalized = normalizeEmail(email);
  if (isPgEnabled()) {
    const res = await query<{ id: string; email: string; name: string; password_hash: string | null; created_at: Date }>(
      `SELECT id, email, name, password_hash, created_at FROM meshwork_users WHERE lower(email) = lower($1)`,
      [normalized]
    );
    const row = res.rows[0];
    if (!row) return null;
    return { id: row.id, email: row.email, name: row.name, password_hash: row.password_hash, createdAt: new Date(row.created_at).toISOString() };
  }
  return loadLocalAuth().users.find((u) => u.email.toLowerCase() === normalized) || null;
}

async function findUserById(id: string): Promise<AuthUser | null> {
  if (isPgEnabled()) {
    const res = await query<{ id: string; email: string; name: string; created_at: Date }>(
      `SELECT id, email, name, created_at FROM meshwork_users WHERE id = $1`,
      [id]
    );
    const row = res.rows[0];
    return row ? { id: row.id, email: row.email, name: row.name, createdAt: new Date(row.created_at).toISOString() } : null;
  }
  const user = loadLocalAuth().users.find((u) => u.id === id);
  return user ? { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt } : null;
}

async function createUserRecord(params: {
  email: string;
  name: string;
  passwordHash: string | null;
}): Promise<AuthUser & { password_hash: string | null }> {
  const id = newId('usr');
  const createdAt = new Date().toISOString();
  if (isPgEnabled()) {
    await query(`INSERT INTO meshwork_users (id, email, name, password_hash, created_at) VALUES ($1,$2,$3,$4,$5)`, [
      id,
      normalizeEmail(params.email),
      params.name.trim(),
      params.passwordHash,
      createdAt,
    ]);
    return { id, email: normalizeEmail(params.email), name: params.name.trim(), createdAt, password_hash: params.passwordHash };
  }
  const user = { id, email: normalizeEmail(params.email), name: params.name.trim(), password_hash: params.passwordHash, createdAt };
  loadLocalAuth().users.push(user);
  saveLocalAuth();
  return { id, email: user.email, name: user.name, createdAt, password_hash: user.password_hash };
}

async function getTenantRecord(id: string): Promise<AuthTenant | null> {
  if (isPgEnabled()) {
    const res = await query<{ id: string; name: string; plan: string; billing_email: string | null; created_at: Date }>(
      `SELECT id, name, plan, billing_email, created_at FROM meshwork_tenants WHERE id = $1`,
      [id]
    );
    const row = res.rows[0];
    return row
      ? {
          id: row.id,
          name: row.name,
          plan: row.plan,
          billingEmail: row.billing_email || '',
          createdAt: new Date(row.created_at).toISOString(),
        }
      : null;
  }
  return loadLocalAuth().tenants.find((t) => t.id === id) || null;
}

async function createTenantRecord(params: { id: string; name: string; plan: string; billingEmail: string }): Promise<AuthTenant> {
  const createdAt = new Date().toISOString();
  if (isPgEnabled()) {
    await query(
      `INSERT INTO meshwork_tenants (id, name, plan, billing_email, created_at) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
      [params.id, params.name, params.plan, params.billingEmail, createdAt]
    );
    return { ...params, createdAt };
  }
  const existing = loadLocalAuth().tenants.find((t) => t.id === params.id);
  if (existing) return existing;
  const tenant = { ...params, createdAt };
  loadLocalAuth().tenants.push(tenant);
  saveLocalAuth();
  return tenant;
}

async function createMembership(params: AuthMembership): Promise<void> {
  if (isPgEnabled()) {
    await query(
      `INSERT INTO meshwork_memberships (user_id, tenant_id, role, department, approval_limit_usd)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (user_id, tenant_id) DO UPDATE SET role = EXCLUDED.role`,
      [params.userId, params.tenantId, params.role, params.department, params.approvalLimitUsd]
    );
    return;
  }
  const data = loadLocalAuth();
  const existing = data.memberships.find((m) => m.userId === params.userId && m.tenantId === params.tenantId);
  if (existing) Object.assign(existing, params);
  else data.memberships.push(params);
  saveLocalAuth();
}

async function getMembership(userId: string, tenantId: string): Promise<AuthMembership | null> {
  if (isPgEnabled()) {
    const res = await query<{ user_id: string; tenant_id: string; role: string; department: string; approval_limit_usd: string }>(
      `SELECT user_id, tenant_id, role, department, approval_limit_usd FROM meshwork_memberships WHERE user_id = $1 AND tenant_id = $2`,
      [userId, tenantId]
    );
    const row = res.rows[0];
    return row
      ? {
          userId: row.user_id,
          tenantId: row.tenant_id,
          role: row.role as Role,
          department: row.department,
          approvalLimitUsd: Number(row.approval_limit_usd),
        }
      : null;
  }
  return loadLocalAuth().memberships.find((m) => m.userId === userId && m.tenantId === tenantId) || null;
}

async function getMembershipsForUser(userId: string): Promise<AuthMembership[]> {
  if (isPgEnabled()) {
    const res = await query<{ user_id: string; tenant_id: string; role: string; department: string; approval_limit_usd: string }>(
      `SELECT user_id, tenant_id, role, department, approval_limit_usd FROM meshwork_memberships WHERE user_id = $1 ORDER BY created_at ASC`,
      [userId]
    );
    return res.rows.map((row) => ({
      userId: row.user_id,
      tenantId: row.tenant_id,
      role: row.role as Role,
      department: row.department,
      approvalLimitUsd: Number(row.approval_limit_usd),
    }));
  }
  return loadLocalAuth().memberships.filter((m) => m.userId === userId);
}

async function insertSession(params: { tokenHash: string; userId: string; tenantId: string; expiresAt: string; userAgent?: string }): Promise<void> {
  if (isPgEnabled()) {
    await query(
      `INSERT INTO meshwork_sessions (token_hash, user_id, tenant_id, expires_at, user_agent) VALUES ($1,$2,$3,$4::timestamptz,$5)`,
      [params.tokenHash, params.userId, params.tenantId, params.expiresAt, params.userAgent || null]
    );
    return;
  }
  loadLocalAuth().sessions.push({
    tokenHash: params.tokenHash,
    userId: params.userId,
    tenantId: params.tenantId,
    expiresAt: params.expiresAt,
    createdAt: new Date().toISOString(),
    userAgent: params.userAgent,
  });
  saveLocalAuth();
}

async function findSessionContext(tokenHash: string): Promise<AuthContext | null> {
  if (isPgEnabled()) {
    const res = await query<{
      user_id: string;
      tenant_id: string;
      expires_at: Date;
      email: string;
      name: string;
      user_created_at: Date;
      tenant_name: string;
      plan: string;
      billing_email: string | null;
      tenant_created_at: Date;
      role: string;
      department: string;
      approval_limit_usd: string;
    }>(
      `SELECT s.user_id, s.tenant_id, s.expires_at,
              u.email, u.name, u.created_at AS user_created_at,
              t.name AS tenant_name, t.plan, t.billing_email, t.created_at AS tenant_created_at,
              m.role, m.department, m.approval_limit_usd
       FROM meshwork_sessions s
       JOIN meshwork_users u ON u.id = s.user_id
       JOIN meshwork_tenants t ON t.id = s.tenant_id
       JOIN meshwork_memberships m ON m.user_id = s.user_id AND m.tenant_id = s.tenant_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [tokenHash]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      authType: 'session',
      sessionHash: tokenHash,
      user: { id: row.user_id, email: row.email, name: row.name, createdAt: new Date(row.user_created_at).toISOString() },
      tenant: {
        id: row.tenant_id,
        name: row.tenant_name,
        plan: row.plan,
        billingEmail: row.billing_email || '',
        createdAt: new Date(row.tenant_created_at).toISOString(),
      },
      role: row.role as Role,
      membership: {
        userId: row.user_id,
        tenantId: row.tenant_id,
        role: row.role as Role,
        department: row.department,
        approvalLimitUsd: Number(row.approval_limit_usd),
      },
    };
  }
  const data = loadLocalAuth();
  const session = data.sessions.find((s) => s.tokenHash === tokenHash && new Date(s.expiresAt).getTime() > Date.now());
  if (!session) return null;
  const user = data.users.find((u) => u.id === session.userId);
  const tenant = data.tenants.find((t) => t.id === session.tenantId);
  const membership = data.memberships.find((m) => m.userId === session.userId && m.tenantId === session.tenantId);
  if (!user || !tenant || !membership) return null;
  return {
    authType: 'session',
    sessionHash: tokenHash,
    user: { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt },
    tenant,
    role: membership.role,
    membership,
  };
}

async function deleteSessionByHash(tokenHash: string): Promise<void> {
  if (isPgEnabled()) {
    await query(`DELETE FROM meshwork_sessions WHERE token_hash = $1`, [tokenHash]);
    return;
  }
  const data = loadLocalAuth();
  data.sessions = data.sessions.filter((s) => s.tokenHash !== tokenHash);
  saveLocalAuth();
}

// ---------- public auth operations ----------

export function isDemoLoginEnabled(): boolean {
  return (process.env.ALLOW_DEMO_LOGIN || '').toLowerCase() !== 'false';
}

export function demoCredentials(): { email: string; password: string } {
  return {
    email: (process.env.DEMO_LOGIN_EMAIL || 'c.bennett@meridian-fs.example').trim(),
    password: process.env.DEMO_LOGIN_PASSWORD || 'Meshwork!2026',
  };
}

function demoUserName(): string {
  return process.env.DEMO_LOGIN_NAME || 'Claire Bennett';
}

export async function initAuth(): Promise<void> {
  if (isPgEnabled()) {
    await query(`DELETE FROM meshwork_sessions WHERE expires_at <= now()`);
    await query(`DELETE FROM meshwork_oidc_states WHERE created_at < now() - interval '15 minutes'`);
  } else {
    const data = loadLocalAuth();
    data.sessions = data.sessions.filter((s) => new Date(s.expiresAt).getTime() > Date.now());
    saveLocalAuth();
  }
  // Ensure the default demo organization + owner account exist.
  const defaults = demoCredentials();
  const state = loadState(DEFAULT_TENANT_ID);
  const existingTenant = await getTenantRecord(DEFAULT_TENANT_ID);
  if (!existingTenant) {
    await createTenantRecord({
      id: DEFAULT_TENANT_ID,
      name: state.organization.name,
      plan: state.organization.plan,
      billingEmail: state.organization.billingEmail || defaults.email,
    });
  }
  let demoUser = await findUserByEmail(defaults.email);
  if (!demoUser) {
    demoUser = await createUserRecord({
      name: demoUserName(),
      email: defaults.email,
      passwordHash: hashPassword(defaults.password),
    });
  } else if (!demoUser.password_hash) {
    // Ensure a password exists for direct login as well.
    if (isPgEnabled()) {
      await query(`UPDATE meshwork_users SET password_hash = $1 WHERE id = $2`, [hashPassword(defaults.password), demoUser.id]);
    } else {
      const local = loadLocalAuth().users.find((u) => u.id === demoUser!.id);
      if (local) {
        local.password_hash = hashPassword(defaults.password);
        saveLocalAuth();
      }
    }
  }
  const membership = await getMembership(demoUser.id, DEFAULT_TENANT_ID);
  if (!membership) {
    await createMembership({
      userId: demoUser.id,
      tenantId: DEFAULT_TENANT_ID,
      role: 'Owner',
      department: 'Platform Architecture',
      approvalLimitUsd: 50000,
    });
  }
}

export async function createSession(
  userId: string,
  tenantId: string,
  userAgent?: string
): Promise<{ token: string; expiresAt: string }> {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await insertSession({ tokenHash, userId, tenantId, expiresAt, userAgent });
  return { token, expiresAt };
}

export async function getSessionByToken(token: string): Promise<AuthContext | null> {
  if (!token || token.length < 20) return null;
  return findSessionContext(hashSessionToken(token));
}

export async function revokeSessionToken(token: string): Promise<void> {
  if (!token) return;
  await deleteSessionByHash(hashSessionToken(token));
}

function passwordProblem(password: string): string | null {
  if (typeof password !== 'string' || password.length < 10) return 'Password must be at least 10 characters.';
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return 'Password must include at least one letter and one number.';
  return null;
}

export async function registerAccount(params: {
  name: string;
  email: string;
  password: string;
  organizationName: string;
  userAgent?: string;
}): Promise<{ token: string; expiresAt: string; context: AuthContext }> {
  const name = params.name.trim();
  const email = normalizeEmail(params.email);
  const orgName = params.organizationName.trim();
  if (name.length < 2) throw new AuthError('Please enter your full name.', 400, 'VALIDATION_ERROR');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AuthError('Please enter a valid email address.', 400, 'VALIDATION_ERROR');
  if (orgName.length < 2) throw new AuthError('Please enter an organization name.', 400, 'VALIDATION_ERROR');
  const pwProblem = passwordProblem(params.password);
  if (pwProblem) throw new AuthError(pwProblem, 400, 'WEAK_PASSWORD');
  const existing = await findUserByEmail(email);
  if (existing) throw new AuthError('An account with this email already exists. Sign in instead.', 409, 'EMAIL_EXISTS');

  const user = await createUserRecord({ email, name, passwordHash: hashPassword(params.password) });
  const tenantId = newId('org');
  const tenant = await createTenantRecord({ id: tenantId, name: orgName, plan: 'Operator Exchange', billingEmail: email });
  await createMembership({ userId: user.id, tenantId, role: 'Owner', department: 'Operations', approvalLimitUsd: 25000 });
  createTenantState(tenantId, { orgName, plan: 'Operator Exchange', billingEmail: email, owner: { name, email } });

  const session = await createSession(user.id, tenantId, params.userAgent);
  const context: AuthContext = {
    authType: 'session',
    sessionHash: hashSessionToken(session.token),
    user,
    tenant,
    role: 'Owner',
    membership: { userId: user.id, tenantId, role: 'Owner', department: 'Operations', approvalLimitUsd: 25000 },
  };
  return { ...session, context };
}

export async function loginAccount(params: {
  email: string;
  password: string;
  tenantId?: string;
  userAgent?: string;
}): Promise<{ token: string; expiresAt: string; context: AuthContext }> {
  const user = await findUserByEmail(params.email);
  if (!user || !verifyPassword(params.password, user.password_hash)) {
    throw new AuthError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
  }
  const memberships = await getMembershipsForUser(user.id);
  if (memberships.length === 0) throw new AuthError('This account has no organization membership.', 403, 'NO_MEMBERSHIP');
  const membership = (params.tenantId && memberships.find((m) => m.tenantId === params.tenantId)) || memberships[0];
  const tenant = await getTenantRecord(membership.tenantId);
  if (!tenant) throw new AuthError('Organization not found.', 404, 'TENANT_NOT_FOUND');
  const session = await createSession(user.id, tenant.id, params.userAgent);
  const context: AuthContext = {
    authType: 'session',
    sessionHash: hashSessionToken(session.token),
    user: { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt },
    tenant,
    role: membership.role,
    membership,
  };
  return { ...session, context };
}

export async function demoLogin(userAgent?: string): Promise<{ token: string; expiresAt: string; context: AuthContext }> {
  if (!isDemoLoginEnabled()) throw new AuthError('Demo sign-in is disabled for this deployment.', 403, 'DEMO_DISABLED');
  const creds = demoCredentials();
  const user = await findUserByEmail(creds.email);
  if (!user) throw new AuthError('Demo workspace is not initialized.', 500, 'DEMO_MISSING');
  const tenant = await getTenantRecord(DEFAULT_TENANT_ID);
  const membership = await getMembership(user.id, DEFAULT_TENANT_ID);
  if (!tenant || !membership) throw new AuthError('Demo workspace is not initialized.', 500, 'DEMO_MISSING');
  const session = await createSession(user.id, tenant.id, userAgent);
  const context: AuthContext = {
    authType: 'session',
    sessionHash: hashSessionToken(session.token),
    user: { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt },
    tenant,
    role: membership.role,
    membership,
  };
  return { ...session, context };
}

export async function provisionSsoUser(params: {
  email: string;
  name: string;
  subject: string;
  organizationName?: string;
  userAgent?: string;
}): Promise<{ token: string; expiresAt: string; context: AuthContext }> {
  const email = normalizeEmail(params.email);
  const allowed = (process.env.SSO_ALLOWED_DOMAINS || '').trim();
  if (allowed) {
    const domains = allowed.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
    const domain = email.split('@')[1] || '';
    if (!domains.includes(domain)) throw new AuthError('This email domain is not allowed for SSO.', 403, 'SSO_DOMAIN_BLOCKED');
  }
  let user = await findUserByEmail(email);
  if (!user) {
    user = await createUserRecord({ email, name: params.name || email.split('@')[0], passwordHash: null });
  }
  let memberships = await getMembershipsForUser(user.id);
  if (memberships.length === 0) {
    const orgName = params.organizationName || `${params.name || email}'s Organization`;
    const tenantId = newId('org');
    await createTenantRecord({ id: tenantId, name: orgName, plan: 'Operator Exchange', billingEmail: email });
    await createMembership({ userId: user.id, tenantId, role: 'Owner', department: 'Operations', approvalLimitUsd: 25000 });
    createTenantState(tenantId, { orgName, plan: 'Operator Exchange', billingEmail: email, owner: { name: params.name || email, email } });
    memberships = await getMembershipsForUser(user.id);
  }
  const membership = memberships[0];
  const tenant = await getTenantRecord(membership.tenantId);
  if (!tenant) throw new AuthError('Organization not found.', 404, 'TENANT_NOT_FOUND');
  const session = await createSession(user.id, tenant.id, params.userAgent);
  const context: AuthContext = {
    authType: 'session',
    sessionHash: hashSessionToken(session.token),
    user: { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt },
    tenant,
    role: membership.role,
    membership,
  };
  return { ...session, context };
}

export async function switchTenantForContext(
  current: AuthContext,
  tenantId: string,
  userAgent?: string
): Promise<{ token: string; expiresAt: string; context: AuthContext }> {
  const membership = await getMembership(current.user.id, tenantId);
  if (!membership) throw new AuthError('You are not a member of that organization.', 403, 'NOT_A_MEMBER');
  const tenant = await getTenantRecord(tenantId);
  if (!tenant) throw new AuthError('Organization not found.', 404, 'TENANT_NOT_FOUND');
  const session = await createSession(current.user.id, tenantId, userAgent);
  return {
    ...session,
    context: {
      authType: 'session',
      sessionHash: hashSessionToken(session.token),
      user: current.user,
      tenant,
      role: membership.role,
      membership,
    },
  };
}

export async function listUserMemberships(userId: string): Promise<Array<AuthMembership & { tenantName: string }>> {
  const memberships = await getMembershipsForUser(userId);
  const out: Array<AuthMembership & { tenantName: string }> = [];
  for (const m of memberships) {
    const tenant = await getTenantRecord(m.tenantId);
    out.push({ ...m, tenantName: tenant?.name || m.tenantId });
  }
  return out;
}

// ---------- OIDC handshake storage (used by sso.ts) ----------

export async function saveOidcState(entry: { state: string; nonce: string; codeVerifier: string; redirectTo: string }): Promise<void> {
  if (isPgEnabled()) {
    await query(
      `INSERT INTO meshwork_oidc_states (state, nonce, code_verifier, redirect_to) VALUES ($1,$2,$3,$4)`,
      [entry.state, entry.nonce, entry.codeVerifier, entry.redirectTo]
    );
    return;
  }
  loadLocalAuth().oidcStates.push({ ...entry, createdAt: new Date().toISOString() });
  saveLocalAuth();
}

export async function consumeOidcState(state: string): Promise<{ state: string; nonce: string; codeVerifier: string; redirectTo: string } | null> {
  if (isPgEnabled()) {
    const res = await query<{ state: string; nonce: string; code_verifier: string; redirect_to: string }>(
      `DELETE FROM meshwork_oidc_states WHERE state = $1 AND created_at > now() - interval '15 minutes' RETURNING state, nonce, code_verifier, redirect_to`,
      [state]
    );
    const row = res.rows[0];
    return row ? { state: row.state, nonce: row.nonce, codeVerifier: row.code_verifier, redirectTo: row.redirect_to } : null;
  }
  const data = loadLocalAuth();
  const idx = data.oidcStates.findIndex((s) => s.state === state);
  if (idx === -1) return null;
  const [entry] = data.oidcStates.splice(idx, 1);
  saveLocalAuth();
  return entry ? { state: entry.state, nonce: entry.nonce, codeVerifier: entry.codeVerifier, redirectTo: entry.redirectTo } : null;
}

// ---------- cookies & middleware ----------

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

export function setSessionCookie(res: Response, token: string, expiresAt: string): void {
  const maxAge = Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
  const secure = (process.env.NODE_ENV === 'production' && (process.env.APP_URL || '').startsWith('https://')) || process.env.COOKIE_SECURE === 'true';
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response): void {
  res.append('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
}

export function extractSessionToken(req: Request): string | null {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  const header = (req.header('x-session-token') || '').trim();
  return header || null;
}

function isPublicApiRoute(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === 'GET' && ['/api/v1/health', '/api/v1/openapi.json', '/api/v1/analytics/public', '/api/v1/catalog', '/api/v1/billing/plans'].includes(path)) return true;
  if (path.startsWith('/api/v1/auth/')) return true;
  if (m === 'POST' && (path === '/api/v1/webhooks/paystack' || path === '/api/v1/webhooks/resend' || path === '/api/v1/webhooks/email-provider')) return true;
  if (m === 'POST' && (path === '/api/v1/a2a/inbox' || path === '/api/v1/evaluators/submission')) return true;
  return false;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Role policy for first-party sessions. API keys are governed by scopes. */
export function roleCanAccess(role: Role, method: string, path: string): boolean {
  const m = method.toUpperCase();
  const mutating = MUTATING.has(m);
  if (role === 'Owner') return true;
  if (role === 'Viewer') return !mutating;

  if (path.startsWith('/api/v1/admin') || path === '/api/v1/capabilities' || /^\/api\/v1\/agents\/[^/]+\/verify$/.test(path)) {
    return role === 'Security Officer' || (role === 'Procurement Admin' && m === 'GET');
  }
  if (path.startsWith('/api/v1/billing')) {
    return role === 'Procurement Admin' || role === 'Security Officer' || m === 'GET';
  }
  if (path.startsWith('/api/v1/payouts')) {
    if (m === 'GET') return true;
    return role === 'Procurement Admin' || role === 'Security Officer';
  }
  if (path.startsWith('/api/v1/developers')) {
    return role === 'Security Officer' || role === 'Procurement Admin' || m === 'GET';
  }
  if (path.startsWith('/api/v1/organization')) {
    if (/\/members(\/|$)/.test(path) && mutating) return false; // Owner only for membership changes
    if (m === 'GET') return true;
    return role === 'Procurement Admin' || role === 'Security Officer';
  }
  if (/^\/api\/v1\/workspaces\/[^/]+\/approvals/.test(path)) {
    return role === 'Human Supervisor' || role === 'Security Officer' || role === 'Procurement Admin' || m === 'GET';
  }
  if (path.startsWith('/api/v1/operations')) {
    return role === 'Security Officer' || m === 'GET';
  }
  return true;
}

export function requestPath(req: Request): string {
  return (req.originalUrl || req.url || '').split('?')[0];
}

/**
 * Resolve session or API key authentication for every /api/v1 request,
 * establish the AsyncLocalStorage tenant context, and enforce auth + RBAC.
 */
export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const traceId = res.getHeader('X-Request-Id');
  const path = requestPath(req);
  if (!path.startsWith('/api/v1')) {
    next();
    return;
  }

  try {
    // Public routes authenticate independently (signed webhooks, callbacks,
    // login/registration endpoints read their own session token when needed).
    if (isPublicApiRoute(req.method, path)) {
      runWithContext({ tenantId: DEFAULT_TENANT_ID, authType: 'system' }, () => next());
      return;
    }

    // 1) First-party session
    const token = extractSessionToken(req);
    if (token) {
      const ctx = await getSessionByToken(token);
      if (ctx) {
        if (!roleCanAccess(ctx.role, req.method, path)) {
          res.status(403).json({
            error: `Your role (${ctx.role}) does not permit this action.`,
            code: 'INSUFFICIENT_ROLE',
            traceId,
          });
          return;
        }
        req.auth = {
          user: ctx.user,
          tenantId: ctx.tenant.id,
          tenantName: ctx.tenant.name,
          role: ctx.role,
          authType: 'session',
          email: ctx.user.email,
        };
        runWithContext(
          { tenantId: ctx.tenant.id, userId: ctx.user.id, role: ctx.role, authType: 'session', email: ctx.user.email },
          () => next()
        );
        return;
      }
    }

    // 2) Developer API key
    const rawApiKey = extractApiKeyHeader(req);
    if (rawApiKey) {
      const authResult = await authenticateApiKey(rawApiKey, req.method, path);
      if (!authResult.ok) {
        res.status(authResult.status).json({ error: authResult.error, code: authResult.code, traceId });
        return;
      }
      req.auth = {
        tenantId: authResult.tenantId,
        role: 'API Key',
        authType: 'apiKey',
        apiKeyId: authResult.keyId,
        apiKeyName: authResult.keyName,
        scopes: authResult.scopes,
      };
      runWithContext(
        { tenantId: authResult.tenantId, authType: 'apiKey', apiKeyId: authResult.keyId, role: 'API Key' },
        () => next()
      );
      return;
    }

    // 3) Public routes
    if (isPublicApiRoute(req.method, path)) {
      runWithContext({ tenantId: DEFAULT_TENANT_ID, authType: 'system' }, () => next());
      return;
    }

    res.status(401).json({
      error: 'Authentication required. Sign in to MESHWORK or provide a valid developer API key.',
      code: 'AUTH_REQUIRED',
      traceId,
    });
  } catch (err) {
    console.error('[auth] middleware error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Authentication check failed.', code: 'AUTH_INTERNAL_ERROR', traceId });
  }
}

function extractApiKeyHeader(req: Request): string | null {
  const auth = req.header('authorization') || '';
  if (/^Bearer\s+mw_(live|test)_/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const headerKey = (req.header('x-api-key') || '').trim();
  if (/^mw_(live|test)_/i.test(headerKey)) return headerKey;
  return null;
}

// ---------- API key authentication + scope + metering ----------

type ApiKeyAuthResult =
  | { ok: true; tenantId: string; keyId: string; keyName: string; scopes: string[] }
  | { ok: false; status: number; error: string; code: string };

export function requiredScopeForRequest(method: string, path: string): string | null {
  const m = method.toUpperCase();
  const p = path.replace(/^\/api\/v1/, '');
  if (p.startsWith('/billing') || p.startsWith('/emails') || p === '/openapi.json' || p === '/state' || p.startsWith('/events') || p === '/catalog') {
    return null;
  }
  if (p.startsWith('/search')) return m === 'GET' ? 'search:read' : 'search:write';
  if (p.startsWith('/storage')) return 'workspaces:write';
  if (p.startsWith('/payouts')) return m === 'GET' ? 'payments:read' : 'payments:write';
  if (m === 'GET' && p.startsWith('/agents')) return 'agents:read';
  if (m === 'POST' && /^\/agents([/]|$)/.test(p)) {
    if (p.endsWith('/bookmark') || p.endsWith('/note') || p.endsWith('/endorse') || p.endsWith('/ping') || p.endsWith('/capabilities') || p.endsWith('/packages')) return 'agents:write';
    return 'agents:register';
  }
  if (p.startsWith('/capabilities')) return 'capabilities:write';
  if (m === 'GET' && /^\/tasks\/[^/]+\/matches/.test(p)) return 'matches:execute';
  if (m === 'GET' && p.startsWith('/tasks')) return 'tasks:read';
  if (p.startsWith('/tasks') || p.startsWith('/proposals')) return 'tasks:write';
  if (p.startsWith('/contracts')) return 'contracts:write';
  if (p.startsWith('/workspaces') || p.startsWith('/delegations')) return 'workspaces:write';
  if (p.startsWith('/executions') || p.startsWith('/artifacts')) return 'executions:read';
  if (p.startsWith('/evidence') || p.startsWith('/verification') || p.startsWith('/evaluators') || p.startsWith('/evaluators')) return 'evidence:write';
  if (p.startsWith('/reputation')) return 'reputation:read';
  if (p.startsWith('/payments')) return 'payments:read';
  if (p.startsWith('/developers')) return 'developers:admin';
  if (p.startsWith('/disputes')) return 'disputes:write';
  if (p.startsWith('/operations')) return 'operations:read';
  return null;
}

export async function authenticateApiKey(rawKey: string, method: string, path: string): Promise<ApiKeyAuthResult> {
  const presentedHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const found = findApiKeyByHash(presentedHash);
  if (!found) {
    return { ok: false, status: 401, error: 'Invalid or revoked API key. Mint a new scoped key in the Developer portal.', code: 'INVALID_API_KEY' };
  }
  const scope = requiredScopeForRequest(method, path);
  if (scope && !found.key.scopes.includes(scope) && !found.key.scopes.includes('*')) {
    return {
      ok: false,
      status: 403,
      error: `API key "${found.key.name}" does not include the required scope "${scope}".`,
      code: 'INSUFFICIENT_SCOPE',
    };
  }
  return runWithContext({ tenantId: found.tenantId, authType: 'apiKey', apiKeyId: found.key.id, role: 'API Key' }, () => {
    const state = loadState(found.tenantId);
    const { consumeApiCall, QuotaExceededError } = requireBillingQuota();
    try {
      if (scope) consumeApiCall(state);
      found.key.lastUsedAt = new Date().toISOString();
      state.auditLog.unshift({
        id: `aud-${crypto.randomBytes(4).toString('hex')}`,
        actor: `API Key: ${found.key.name}`,
        action: 'api.request.metered',
        resource: `${method} ${path}`,
        tenant: state.organization.name,
        outcome: 'allowed',
        detail: `Scope ${scope} · quota ${state.billing.apiCallsUsed}/${state.billing.apiCallsIncluded} included · ${state.billing.apiCreditsRemaining} credits left.`,
        timestamp: new Date().toISOString(),
      });
      if (state.auditLog.length > 400) state.auditLog = state.auditLog.slice(0, 400);
      saveState(state, found.tenantId);
      return { ok: true as const, tenantId: found.tenantId, keyId: found.key.id, keyName: found.key.name, scopes: found.key.scopes };
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        return { ok: false as const, status: 429, error: err.message, code: err.code || 'API_QUOTA_EXCEEDED' };
      }
      throw err;
    }
  });
}

// Static import is safe: billingRoutes does not import auth.ts.
import * as billingModule from './billingRoutes';
function requireBillingQuota() {
  return {
    consumeApiCall: billingModule.consumeApiCall,
    QuotaExceededError: billingModule.QuotaExceededError,
  };
}
