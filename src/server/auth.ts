/**
 * MESHWORK authentication, sessions, RBAC and tenant isolation.
 *
 * - Email/password accounts with scrypt hashing
 * - HttpOnly session cookies persisted in PostgreSQL (JSON fallback locally)
 * - Organization memberships + roles (Owner, Procurement Admin, Human Supervisor,
 *   Security Officer, Viewer) and tenant context via AsyncLocalStorage
 * - Demo login (POST /api/v1/auth/demo) is available only when
 *   ALLOW_DEMO_LOGIN === 'true' (disabled by default)
 * - OIDC SSO endpoints live in sso.ts
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import {
  csrfCookieValue,
  csrfHeaderValue,
  csrfTokensMatch,
  ensureCsrfCookie,
  looksLikeCsrfToken,
} from './csrf';
import { isPgEnabled, query, withTransaction } from './db';
import {
  DEFAULT_TENANT_ID,
  createTenantState,
  findApiKeyByHash,
  loadState,
  runWithContext,
  saveState,
} from './store';
import { dispatchEmail, getAppUrl } from './email';
import {
  effectivePlanEntitlements,
  isEntryPlan,
  planIdFromOrgPlan,
  subscriptionKeepsAccess,
  trialActive,
  trialExpired,
  trialStarted,
} from '../domain/billing';

export const SESSION_COOKIE = 'mw_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Pricing-page trial length: 2 days of full plan entitlements on signup. */
const TRIAL_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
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
  /** Trial signup window (pricing-page 2-day trial). Undefined = no trial. */
  trialStartAt?: string;
  trialEndsAt?: string;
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

let equalizerHash: string | null = null;
function timingEqualizer(password: string): boolean {
  // Burn the same scrypt work for unknown accounts so existence is not a timing oracle.
  if (!equalizerHash) equalizerHash = hashPassword('meshwork-timing-equalizer');
  return verifyPassword(password, equalizerHash);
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
  oidcStates: Array<{ state: string; nonce: string; codeVerifier: string; redirectTo: string; createdAt: string; binding?: string | null }>;
  ssoIdentities: Array<{ issuer: string; subject: string; userId: string }>;
}

let localAuth: LocalAuthData | null = null;

function loadLocalAuth(): LocalAuthData {
  if (localAuth) return localAuth;
  try {
    if (fs.existsSync(AUTH_FILE)) {
      localAuth = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf-8')) as LocalAuthData;
      if (!Array.isArray(localAuth.ssoIdentities)) localAuth.ssoIdentities = [];
    } else {
      localAuth = { users: [], tenants: [], memberships: [], sessions: [], oidcStates: [], ssoIdentities: [] };
    }
  } catch {
    localAuth = { users: [], tenants: [], memberships: [], sessions: [], oidcStates: [], ssoIdentities: [] };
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
  const email = normalizeEmail(params.email);
  if (isPgEnabled()) {
    try {
      await query(`INSERT INTO meshwork_users (id, email, name, password_hash, created_at) VALUES ($1,$2,$3,$4,$5)`, [
        id,
        email,
        params.name.trim(),
        params.passwordHash,
        createdAt,
      ]);
    } catch (err: any) {
      if (err && (err.code === '23505' || String(err.message || '').includes('unique constraint'))) {
        throw new AuthError('An account with this email already exists. Sign in instead.', 409, 'EMAIL_EXISTS');
      }
      throw err;
    }
    return { id, email, name: params.name.trim(), createdAt, password_hash: params.passwordHash };
  }
  const data = loadLocalAuth();
  const taken = data.users.some((u) => u.email.toLowerCase() === email.toLowerCase());
  if (taken) throw new AuthError('An account with this email already exists. Sign in instead.', 409, 'EMAIL_EXISTS');
  const user = { id, email, name: params.name.trim(), password_hash: params.passwordHash, createdAt };
  data.users.push(user);
  saveLocalAuth();
  return { id, email: user.email, name: user.name, createdAt, password_hash: user.password_hash };
}

async function getTenantRecord(id: string): Promise<AuthTenant | null> {
  if (isPgEnabled()) {
    const res = await query<{
      id: string;
      name: string;
      plan: string;
      billing_email: string | null;
      created_at: Date;
      trial_start_at: Date | null;
      trial_ends_at: Date | null;
    }>(
      `SELECT id, name, plan, billing_email, created_at, trial_start_at, trial_ends_at FROM meshwork_tenants WHERE id = $1`,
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
          trialStartAt: row.trial_start_at ? new Date(row.trial_start_at).toISOString() : undefined,
          trialEndsAt: row.trial_ends_at ? new Date(row.trial_ends_at).toISOString() : undefined,
        }
      : null;
  }
  return loadLocalAuth().tenants.find((t) => t.id === id) || null;
}

async function createTenantRecord(params: {
  id: string;
  name: string;
  plan: string;
  billingEmail: string;
  trialStartAt?: string;
  trialEndsAt?: string;
}): Promise<AuthTenant> {
  const createdAt = new Date().toISOString();
  if (isPgEnabled()) {
    await query(
      `INSERT INTO meshwork_tenants (id, name, plan, billing_email, created_at, trial_start_at, trial_ends_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
      [params.id, params.name, params.plan, params.billingEmail, createdAt, params.trialStartAt || null, params.trialEndsAt || null]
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
      trial_start_at: Date | null;
      trial_ends_at: Date | null;
      role: string;
      department: string;
      approval_limit_usd: string;
    }>(
      `SELECT s.user_id, s.tenant_id, s.expires_at,
              u.email, u.name, u.created_at AS user_created_at,
              t.name AS tenant_name, t.plan, t.billing_email, t.created_at AS tenant_created_at,
              t.trial_start_at, t.trial_ends_at,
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
        trialStartAt: row.trial_start_at ? new Date(row.trial_start_at).toISOString() : undefined,
        trialEndsAt: row.trial_ends_at ? new Date(row.trial_ends_at).toISOString() : undefined,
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

const SESSION_INACTIVITY_MS = 30 * 60 * 1000;

export async function touchSession(tokenHash: string): Promise<void> {
  // Sliding inactivity re-auth: extend only up to the absolute SESSION_TTL_MS
  // cap measured from creation, so an idle session dies even with a live cookie.
  if (isPgEnabled()) {
    await query(
      `UPDATE meshwork_sessions
          SET expires_at = LEAST(created_at + interval '7 days', now() + interval '30 minutes')
        WHERE token_hash = $1 AND expires_at > now()`,
      [tokenHash]
    );
    return;
  }
  const data = loadLocalAuth();
  const session = data.sessions.find((s) => s.tokenHash === tokenHash);
  if (!session) return;
  const created = session.createdAt ? new Date(session.createdAt).getTime() : Date.now();
  const absoluteCap = new Date(created + SESSION_TTL_MS).getTime();
  const sliding = Date.now() + SESSION_INACTIVITY_MS;
  const next = Math.min(absoluteCap, sliding);
  session.expiresAt = new Date(next).toISOString();
  saveLocalAuth();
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
  // Demo login is opt-in: off unless the deployment explicitly enables it with
  // ALLOW_DEMO_LOGIN=true exactly (CI sets it so smokes keep working).
  return (process.env.ALLOW_DEMO_LOGIN || '').toLowerCase() === 'true';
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

async function findDemoSeatUser(): Promise<AuthUser | null> {
  if (isPgEnabled()) {
    const res = await query<{ user_id: string }>(
      `SELECT user_id FROM meshwork_memberships WHERE tenant_id = $1 AND department = 'Platform Architecture' LIMIT 1`,
      [DEFAULT_TENANT_ID]
    );
    const row = res.rows[0];
    if (!row) return null;
    return findUserById(row.user_id);
  }
  const data = loadLocalAuth();
  const membership = data.memberships.find((m) => m.tenantId === DEFAULT_TENANT_ID && m.department === 'Platform Architecture');
  if (!membership) return null;
  return findUserById(membership.userId);
}

async function setUserPasswordHash(userId: string, hash: string | null): Promise<void> {
  if (isPgEnabled()) {
    await query(`UPDATE meshwork_users SET password_hash = $1 WHERE id = $2`, [hash, userId]);
    return;
  }
  const local = loadLocalAuth().users.find((u) => u.id === userId);
  if (local) {
    local.password_hash = hash;
    saveLocalAuth();
  }
}

async function disableUserPassword(userId: string): Promise<void> {
  await setUserPasswordHash(userId, null);
  await revokeAllSessionsForUser(userId);
}

export async function initAuth(): Promise<void> {
  if (isPgEnabled()) {
    await query(`DELETE FROM meshwork_sessions WHERE expires_at <= now()`);
    await query(`DELETE FROM meshwork_oidc_states WHERE created_at < now() - interval '15 minutes'`);
    await query(`ALTER TABLE meshwork_oidc_states ADD COLUMN IF NOT EXISTS binding text`).catch(() => undefined);
    await query(`ALTER TABLE meshwork_tenants ADD COLUMN IF NOT EXISTS trial_start_at timestamptz`).catch(() => undefined);
    await query(`ALTER TABLE meshwork_tenants ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz`).catch(() => undefined);
    await query(`CREATE TABLE IF NOT EXISTS meshwork_sso_identities (
      issuer text NOT NULL,
      subject text NOT NULL,
      user_id text NOT NULL REFERENCES meshwork_users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (issuer, subject)
    )`).catch(() => undefined);
    await query(`CREATE INDEX IF NOT EXISTS idx_meshwork_sso_identities_user ON meshwork_sso_identities(user_id)`).catch(() => undefined);
  } else {
    const data = loadLocalAuth();
    data.sessions = data.sessions.filter((s) => new Date(s.expiresAt).getTime() > Date.now());
    const cutoff = Date.now() - 15 * 60 * 1000;
    data.oidcStates = data.oidcStates.filter((s) => new Date(s.createdAt).getTime() > cutoff);
    saveLocalAuth();
  }
  // Ensure the default demo organization + owner account exist.
  const defaults = demoCredentials();
  const enabled = isDemoLoginEnabled();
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
  // DEMO_LOGIN_EMAIL rotation: the previous demo email holder (the Owner seat
  // on the demo org) must lose its credential instead of staying loginable.
  let demoUser = await findUserByEmail(defaults.email);
  const seatUser = await findDemoSeatUser();
  if (!demoUser && seatUser) {
    // DEMO_LOGIN_EMAIL rotated: the previous demo email holder keeps its row
    // but its credential dies so the old email can never sign in again.
    await disableUserPassword(seatUser.id);
  }
  const isSeatUser = Boolean(demoUser && seatUser && demoUser.id === seatUser.id);
  let createdFresh = false;
  if (!demoUser) {
    demoUser = await createUserRecord({
      name: demoUserName(),
      email: defaults.email,
      passwordHash: enabled ? hashPassword(defaults.password) : null,
    });
    createdFresh = true;
  } else if (!seatUser || isSeatUser) {
    if (enabled) {
      // Always rotate the demo credential to the configured password so a stale
      // seeded hash can never outlive DEMO_LOGIN_PASSWORD rotation.
      await setUserPasswordHash(demoUser.id, hashPassword(defaults.password));
    } else {
      // Demo login disabled: the demo credential path is dead even though the
      // seeded row exists.
      await disableUserPassword(demoUser.id);
    }
  }
  if (!seatUser || isSeatUser || createdFresh) {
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

export async function revokeAllSessionsForUser(userId: string): Promise<void> {
  if (isPgEnabled()) {
    await query(`DELETE FROM meshwork_sessions WHERE user_id = $1`, [userId]);
    return;
  }
  const data = loadLocalAuth();
  data.sessions = data.sessions.filter((s) => s.userId !== userId);
  saveLocalAuth();
}

// ---------- per-account login lockout (brute force) ----------

interface StrikeBucket {
  count: number;
  lastAt: number;
}
const strikeWindows = new Map<string, StrikeBucket>();
const STRIKE_WINDOW_MS = 15 * 60 * 1000;
const STRIKE_LOCK_THRESHOLD = 5;

function accountThrottle(email: string, failed: boolean): { blocked: boolean; retryAfterSeconds: number } {
  const key = normalizeEmail(email);
  const now = Date.now();
  if (strikeWindows.size > 10000) {
    for (const [k, b] of strikeWindows) {
      if (now - b.lastAt > STRIKE_WINDOW_MS) strikeWindows.delete(k);
    }
  }
  const bucket = strikeWindows.get(key);
  if (!bucket || now - bucket.lastAt > STRIKE_WINDOW_MS) {
    if (!failed) return { blocked: false, retryAfterSeconds: 0 };
    strikeWindows.set(key, { count: 1, lastAt: now });
    return { blocked: false, retryAfterSeconds: 0 };
  }
  if (failed) {
    bucket.count += 1;
    bucket.lastAt = now;
  } else {
    bucket.count = 0;
    bucket.lastAt = now;
    return { blocked: false, retryAfterSeconds: 0 };
  }
  if (bucket.count >= STRIKE_LOCK_THRESHOLD) {
    const extra = Math.max(0, bucket.count - STRIKE_LOCK_THRESHOLD);
    const lockSeconds = Math.min(900, 30 * Math.pow(2, extra));
    const lockedUntil = bucket.lastAt + lockSeconds * 1000;
    if (now < lockedUntil) {
      return { blocked: true, retryAfterSeconds: Math.ceil((lockedUntil - now) / 1000) };
    }
  }
  return { blocked: false, retryAfterSeconds: 0 };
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
  // Pricing-page signup: free Operator Exchange plan plus a 2-day trial that
  // grants full (Enterprise Growth) entitlements until trialEndsAt.
  const trialStartAt = new Date().toISOString();
  const trialEndsAt = new Date(Date.now() + TRIAL_DAYS_MS).toISOString();
  const tenant = await createTenantRecord({
    id: tenantId,
    name: orgName,
    plan: 'operator_exchange',
    billingEmail: email,
    trialStartAt,
    trialEndsAt,
  });
  await createMembership({ userId: user.id, tenantId, role: 'Owner', department: 'Operations', approvalLimitUsd: 25000 });
  createTenantState(tenantId, {
    orgName,
    plan: 'Operator Exchange',
    billingEmail: email,
    owner: { name, email },
    trialStartAt,
    trialEndsAt,
  });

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
  if (!isDemoLoginEnabled() && normalizeEmail(params.email) === normalizeEmail(demoCredentials().email)) {
    throw new AuthError('Demo sign-in is disabled for this deployment.', 403, 'DEMO_DISABLED');
  }
  const throttle = accountThrottle(params.email, false);
  if (throttle.blocked) {
    throw new AuthError(`Too many sign-in attempts for this account. Try again in ${throttle.retryAfterSeconds} seconds.`, 429, 'TOO_MANY_ATTEMPTS');
  }
  const user = await findUserByEmail(params.email);
  const valid = user ? verifyPassword(params.password, user.password_hash) : timingEqualizer(params.password);
  if (!user || !valid) {
    accountThrottle(params.email, true);
    throw new AuthError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
  }
  accountThrottle(params.email, false);
  const memberships = await getMembershipsForUser(user.id);
  if (memberships.length === 0) throw new AuthError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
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

// ---------- password reset (stateless HMAC tokens bound to the password hash) ----------

const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;
const RESET_COOLDOWN_MS = 60_000;

function resetTokenSigningSecret(): string {
  const envSecret = (process.env.RESET_TOKEN_SECRET || '').trim();
  if (envSecret.length >= 32) return envSecret;
  const file = path.join(DATA_DIR, 'reset-token-secret.json');
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { secret?: unknown };
      if (parsed && typeof parsed.secret === 'string' && parsed.secret.length >= 32) return parsed.secret;
    }
  } catch {
    /* fall through to regenerate */
  }
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ secret }), 'utf-8');
  } catch {
    /* in-memory secret only: tokens stay valid for this process lifetime */
  }
  return secret;
}

interface ResetTokenPayload {
  uid: string;
  exp: number;
  /** sha256(passwordHash) prefix: binds the token to the hash in force when issued. */
  h: string;
}

function issuePasswordResetToken(userId: string, passwordHash: string | null): string {
  const secret = resetTokenSigningSecret();
  const h = crypto.createHash('sha256').update(passwordHash || 'none').digest('hex').slice(0, 16);
  const payload: ResetTokenPayload = { uid: userId, exp: Date.now() + RESET_TOKEN_TTL_MS, h };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyPasswordResetToken(token: string): ResetTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  let payload: ResetTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')) as ResetTokenPayload;
  } catch {
    return null;
  }
  if (!payload || typeof payload.uid !== 'string' || typeof payload.exp !== 'number' || typeof payload.h !== 'string') return null;
  const secret = resetTokenSigningSecret();
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  const presented = Buffer.from(sig, 'base64url');
  if (expected.length !== presented.length || !crypto.timingSafeEqual(expected, presented)) return null;
  if (!Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
  return payload;
}

const resetCooldowns = new Map<string, number>();

/** Send (or cooldown-skip) the password reset email for an existing account. */
export async function requestPasswordReset(email: string): Promise<{ sent: boolean }> {
  const user = await findUserByEmail(email);
  if (!user || !user.password_hash) return { sent: false };
  const cooldownKey = normalizeEmail(email).toLowerCase();
  const last = resetCooldowns.get(cooldownKey) || 0;
  if (Date.now() - last < RESET_COOLDOWN_MS) return { sent: true };
  resetCooldowns.set(cooldownKey, Date.now());
  const token = issuePasswordResetToken(user.id, user.password_hash);
  const memberships = await listUserMemberships(user.id);
  const tenantId = memberships.length > 0 ? memberships[0].tenantId : DEFAULT_TENANT_ID;
  const state = loadState(tenantId);
  const resetUrl = `${getAppUrl()}/reset-password?token=${encodeURIComponent(token)}`;
  await dispatchEmail(state, {
    eventType: 'auth.password_reset',
    to: [user.email],
    resourceId: `user:${user.id}:password_reset`,
    idempotencyKey: `auth:password_reset:${cooldownKey}:${Math.floor(Date.now() / 60000)}`,
    data: { email: user.email, token },
    details: [{ label: 'Account', value: user.email }],
    ctaLabel: 'Reset your password',
    ctaPath: `/reset-password?token=${encodeURIComponent(token)}`,
  });
  saveState(state, tenantId);
  return { sent: true };
}

/** Apply a verified reset token: new password hash, every existing session revoked. */
export async function resetPassword(token: string, password: string): Promise<{ ok: boolean; reason?: string }> {
  const payload = verifyPasswordResetToken(token);
  if (!payload) return { ok: false, reason: 'INVALID_TOKEN' };
  const pwProblem = passwordProblem(password);
  if (pwProblem) return { ok: false, reason: 'WEAK_PASSWORD' };
  const user = await findUserById(payload.uid);
  if (!user) return { ok: false, reason: 'INVALID_TOKEN' };
  const withHash = await findUserByEmail(user.email);
  const currentHash = withHash ? withHash.password_hash : null;
  const expectedH = crypto.createHash('sha256').update(currentHash || 'none').digest('hex').slice(0, 16);
  if (payload.h !== expectedH) return { ok: false, reason: 'STALE_TOKEN' };
  const newHash = hashPassword(password);
  if (isPgEnabled()) {
    await query(`UPDATE meshwork_users SET password_hash = $1 WHERE id = $2`, [newHash, user.id]);
  } else {
    const data = loadLocalAuth();
    const idx = data.users.findIndex((u) => u.id === user.id);
    if (idx === -1) return { ok: false, reason: 'INVALID_TOKEN' };
    data.users[idx] = { ...data.users[idx], password_hash: newHash };
    saveLocalAuth();
  }
  await revokeAllSessionsForUser(user.id);
  return { ok: true };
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

async function ssoIdentityUserId(issuer: string, subject: string): Promise<string | null> {
  if (isPgEnabled()) {
    const res = await query<{ user_id: string }>(
      `SELECT user_id FROM meshwork_sso_identities WHERE issuer = $1 AND subject = $2`,
      [issuer, subject]
    );
    return res.rows[0]?.user_id || null;
  }
  const data = loadLocalAuth();
  const row = (data.ssoIdentities || []).find((i) => i.issuer === issuer && i.subject === subject);
  return row ? row.userId : null;
}

async function bindSsoIdentity(issuer: string, subject: string, userId: string): Promise<void> {
  if (isPgEnabled()) {
    await query(
      `INSERT INTO meshwork_sso_identities (issuer, subject, user_id) VALUES ($1,$2,$3)
       ON CONFLICT (issuer, subject) DO UPDATE SET user_id = EXCLUDED.user_id`,
      [issuer, subject, userId]
    );
    return;
  }
  const data = loadLocalAuth();
  if (!Array.isArray(data.ssoIdentities)) data.ssoIdentities = [];
  const existing = data.ssoIdentities.find((i) => i.issuer === issuer && i.subject === subject);
  if (existing) existing.userId = userId;
  else data.ssoIdentities.push({ issuer, subject, userId });
  saveLocalAuth();
}

export async function provisionSsoUser(params: {
  email: string;
  name: string;
  subject: string;
  issuer: string;
  organizationName?: string;
  userAgent?: string;
}): Promise<{ token: string; expiresAt: string; context: AuthContext }> {
  const email = normalizeEmail(params.email);
  const allowed = (process.env.SSO_ALLOWED_DOMAINS || '').trim();
  if (allowed) {
    const domains = allowed.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
    const at = email.indexOf('@');
    const lastAt = email.lastIndexOf('@');
    if (at === -1 || at !== lastAt) {
      throw new AuthError('This email domain is not allowed for SSO.', 403, 'SSO_DOMAIN_BLOCKED');
    }
    const local = email.slice(0, at);
    const domain = email.slice(lastAt + 1).toLowerCase();
    if (!local || !domain || !domains.includes(domain)) {
      throw new AuthError('This email domain is not allowed for SSO.', 403, 'SSO_DOMAIN_BLOCKED');
    }
  }
  // F8: bind the account to the IdP subject per issuer instead of joining by email only.
  const identityUserId = await ssoIdentityUserId(params.issuer, params.subject);
  let user = identityUserId ? await findUserById(identityUserId) : null;
  if (!user) user = await findUserByEmail(email);
  if (!user) {
    try {
      user = await createUserRecord({ email, name: params.name || email.split('@')[0], passwordHash: null });
    } catch (err) {
      if (err instanceof AuthError && err.code === 'EMAIL_EXISTS') {
        user = await findUserByEmail(email);
      } else {
        throw err;
      }
    }
    if (!user) throw new AuthError('Unable to provision your SSO account.', 500, 'SSO_PROVISION_FAILED');
  }
  if (!identityUserId) await bindSsoIdentity(params.issuer, params.subject, user.id);
  let memberships = await getMembershipsForUser(user.id);
  const orgName = params.organizationName ? params.organizationName.trim() : '';
  let membership: AuthMembership | null = null;
  let provisionedTenantId: string | null = null;
  if (isPgEnabled()) {
    await withTransaction(async (client) => {
      await client.query('SELECT id FROM meshwork_users WHERE id = $1 FOR UPDATE', [user.id]);
      const lock = await client.query(`SELECT user_id, tenant_id, role FROM meshwork_memberships WHERE user_id = $1`, [user.id]);
      memberships = lock.rows.map((r: any) => ({ userId: user.id, tenantId: r.tenant_id, role: r.role as Role, department: '', approvalLimitUsd: 0 }));
      if (memberships.length === 0) {
        const declaredOrg = orgName || `${params.name || email}'s Organization`;
        const tenantId = newId('org');
        await client.query(
          `INSERT INTO meshwork_tenants (id, name, plan, billing_email, created_at) VALUES ($1,$2,$3,$4,now())`,
          [tenantId, declaredOrg, 'Operator Exchange', email]
        );
        await client.query(
          `INSERT INTO meshwork_memberships (user_id, tenant_id, role, department, approval_limit_usd) VALUES ($1,$2,'Owner','Operations',25000)`,
          [user.id, tenantId]
        );
        provisionedTenantId = tenantId;
        createTenantState(tenantId, { orgName: declaredOrg, plan: 'Operator Exchange', billingEmail: email, owner: { name: params.name || email, email } });
      }
    });
    memberships = await getMembershipsForUser(user.id);
    if (provisionedTenantId) {
      membership = memberships.find((m) => m.tenantId === provisionedTenantId) || memberships[0] || null;
    }
  } else {
    if (memberships.length === 0) {
      const declaredOrg = orgName || `${params.name || email}'s Organization`;
      const tenantId = newId('org');
      await createTenantRecord({ id: tenantId, name: declaredOrg, plan: 'Operator Exchange', billingEmail: email });
      await createMembership({ userId: user.id, tenantId, role: 'Owner', department: 'Operations', approvalLimitUsd: 25000 });
      createTenantState(tenantId, { orgName: declaredOrg, plan: 'Operator Exchange', billingEmail: email, owner: { name: params.name || email, email } });
      memberships = await getMembershipsForUser(user.id);
    }
  }
  if (!membership && orgName) {
    // Honor the IdP-declared organization instead of an arbitrary existing org.
    const tenants: AuthTenant[] = [];
    for (const m of memberships) {
      const t = await getTenantRecord(m.tenantId);
      if (t) tenants.push(t);
    }
    const matched = memberships.find((m, i) => tenants[i] && tenants[i].name.toLowerCase() === orgName.toLowerCase());
    if (matched) {
      membership = matched;
    } else {
      const tenantId = newId('org');
      await createTenantRecord({ id: tenantId, name: orgName, plan: 'Operator Exchange', billingEmail: email });
      await createMembership({ userId: user.id, tenantId, role: 'Owner', department: 'Operations', approvalLimitUsd: 25000 });
      createTenantState(tenantId, { orgName, plan: 'Operator Exchange', billingEmail: email, owner: { name: params.name || email, email } });
      membership = { userId: user.id, tenantId, role: 'Owner', department: 'Operations', approvalLimitUsd: 25000 };
    }
  }
  if (!membership) membership = memberships[0] || null;
  if (!membership) throw new AuthError('Unable to resolve your SSO organization.', 500, 'SSO_PROVISION_FAILED');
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

export async function saveOidcState(entry: { state: string; nonce: string; codeVerifier: string; redirectTo: string; binding: string | null }): Promise<void> {
  if (isPgEnabled()) {
    await query(
      `INSERT INTO meshwork_oidc_states (state, nonce, code_verifier, redirect_to, binding) VALUES ($1,$2,$3,$4,$5)`,
      [entry.state, entry.nonce, entry.codeVerifier, entry.redirectTo, entry.binding]
    );
    return;
  }
  loadLocalAuth().oidcStates.push({ ...entry, createdAt: new Date().toISOString(), binding: entry.binding ?? null });
  saveLocalAuth();
}

export async function consumeOidcState(state: string): Promise<{ state: string; nonce: string; codeVerifier: string; redirectTo: string; binding: string | null } | null> {
  if (isPgEnabled()) {
    const res = await query<{ state: string; nonce: string; code_verifier: string; redirect_to: string; binding: string | null }>(
      `DELETE FROM meshwork_oidc_states WHERE state = $1 AND created_at > now() - interval '15 minutes' RETURNING state, nonce, code_verifier, redirect_to, binding`,
      [state]
    );
    const row = res.rows[0];
    return row ? { state: row.state, nonce: row.nonce, codeVerifier: row.code_verifier, redirectTo: row.redirect_to, binding: row.binding ?? null } : null;
  }
  const data = loadLocalAuth();
  const cutoff = Date.now() - 15 * 60 * 1000;
  const idx = data.oidcStates.findIndex((s) => s.state === state && new Date(s.createdAt).getTime() > cutoff);
  if (idx === -1) return null;
  const [entry] = data.oidcStates.splice(idx, 1);
  saveLocalAuth();
  return entry ? { state: entry.state, nonce: entry.nonce, codeVerifier: entry.codeVerifier, redirectTo: entry.redirectTo, binding: entry.binding ?? null } : null;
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
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      // Malformed percent-escape: treat the cookie as absent instead of 500ing.
      continue;
    }
  }
  return out;
}

export function cookieSecure(): boolean {
  // Secure in production regardless of APP_URL scheme (TLS is terminated at
  // the proxy/load balancer); COOKIE_SECURE=true forces it anywhere.
  return process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === 'true';
}

export function sessionCookieName(secure: boolean): string {
  // __Host- prefix (Secure + Path=/ + no Domain) when the cookie is Secure.
  return secure ? '__Host-mw_session' : SESSION_COOKIE;
}

export function setSessionCookie(res: Response, token: string, expiresAt: string): void {
  const maxAge = Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
  const secure = cookieSecure();
  const name = sessionCookieName(secure);
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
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
  const secure = cookieSecure();
  const flags = `Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure ? '; Secure' : ''}`;
  // Mirror the set-cookie flags exactly (and clear the legacy name too).
  res.append('Set-Cookie', `${sessionCookieName(secure)}=; ${flags}`);
  res.append('Set-Cookie', `${SESSION_COOKIE}=; ${flags}`);
}

export function extractSessionToken(req: Request): string | null {
  const cookies = parseCookies(req.headers.cookie);
  const secure = cookieSecure();
  const hostName = sessionCookieName(secure);
  if (cookies[hostName]) return cookies[hostName];
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  const header = (req.header('x-session-token') || '').trim();
  return header || null;
}

/**
 * Cookie channel first, header bearer second: an expired/malformed cookie must
 * not shadow a valid x-session-token header, and vice versa the first channel
 * that yields a live session wins.
 */
export async function resolveRequestSession(req: Request): Promise<{ token: string | null; ctx: AuthContext | null; viaCookie: boolean }> {
  const cookies = parseCookies(req.headers.cookie);
  const secure = cookieSecure();
  const candidates: string[] = [];
  const hostName = sessionCookieName(secure);
  if (cookies[hostName]) candidates.push(cookies[hostName]);
  if (cookies[SESSION_COOKIE] && cookies[SESSION_COOKIE] !== cookies[hostName]) candidates.push(cookies[SESSION_COOKIE]);
  const cookieChannels = candidates.length;
  const header = (req.header('x-session-token') || '').trim();
  if (header) candidates.push(header);
  for (let i = 0; i < candidates.length; i += 1) {
    const token = candidates[i];
    if (!token) continue;
    const ctx = await getSessionByToken(token);
    if (ctx) return { token, ctx, viaCookie: i < cookieChannels };
  }
  return { token: null, ctx: null, viaCookie: false };
}

function isPublicApiRoute(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === 'GET' && ['/api/v1/health', '/api/v1/openapi.json', '/api/v1/analytics/public', '/api/v1/catalog', '/api/v1/billing/plans'].includes(path)) return true;
  // Only the exact known auth endpoints are public; the /api/v1/auth subtree is
  // default-deny for anything else (wrong method, future subroutes).
  const authPublic: Array<[string, string]> = [
    ['GET', '/api/v1/auth/config'],
    ['GET', '/api/v1/auth/me'],
    ['GET', '/api/v1/auth/sso/start'],
    ['GET', '/api/v1/auth/sso/callback'],
    ['POST', '/api/v1/auth/sso/callback'],
    ['POST', '/api/v1/auth/register'],
    ['POST', '/api/v1/auth/login'],
    ['POST', '/api/v1/auth/demo'],
    ['POST', '/api/v1/auth/logout'],
    ['POST', '/api/v1/auth/switch-tenant'],
    ['POST', '/api/v1/auth/forgot-password'],
    ['POST', '/api/v1/auth/reset-password'],
  ];
  if (path.startsWith('/api/v1/auth/')) {
    return authPublic.some(([pm, p]) => pm === m && p === path);
  }
  if (m === 'POST' && (path === '/api/v1/webhooks/paystack' || path === '/api/v1/webhooks/resend' || path === '/api/v1/webhooks/email-provider')) return true;
  if (m === 'POST' && (path === '/api/v1/a2a/inbox' || path === '/api/v1/evaluators/submission')) return true;
  return false;
}

export const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Routes exempt from the double-submit CSRF gate:
 *  - pre-session auth (login/register/demo/SSO) issue or consume their own
 *    session token before any CSRF pair exists;
 *  - signed public webhook receivers authenticate by payload signature, not by
 *    the session cookie channel, and developer API keys prove themselves.
 */
const CSRF_EXEMPT_ROUTES = new Set([
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/demo',
  'POST /api/v1/auth/forgot-password',
  'POST /api/v1/auth/reset-password',
  'GET /api/v1/auth/config',
  'GET /api/v1/auth/me',
  'GET /api/v1/auth/sso/start',
  'GET /api/v1/auth/sso/callback',
  'POST /api/v1/auth/sso/callback',
  'POST /api/v1/webhooks/paystack',
  'POST /api/v1/webhooks/resend',
  'POST /api/v1/webhooks/email-provider',
  'POST /api/v1/a2a/inbox',
  'POST /api/v1/evaluators/submission',
]);

function csrfExemptRoute(method: string, path: string): boolean {
  return CSRF_EXEMPT_ROUTES.has(`${String(method || 'GET').toUpperCase()} ${path}`);
}

function csrfDeny(res: Response, traceId: unknown): void {
  res.status(403).json({
    error: 'Session security token missing or invalid. Reload MESHWORK and try again.',
    code: 'CSRF_INVALID',
    traceId,
  });
}

/**
 * A valid developer API key (Bearer or x-api-key) authorizes this exact
 * request, so its presence proves intent the same way the CSRF pair would.
 * Checked without metering side effects; authenticateApiKey stays the only
 * place that meters.
 */
async function developerKeyProvesRequest(req: Request, method: string, path: string): Promise<boolean> {
  const raw = extractApiKeyHeader(req);
  if (!raw) return false;
  const presentedHash = crypto.createHash('sha256').update(raw).digest('hex');
  const found = findApiKeyByHash(presentedHash);
  if (!found) return false;
  return apiKeyScopeError(found, method, path) === null;
}

/**
 * Double-submit gate for session-cookie-authenticated mutating calls reached
 * through public routes (logout, tenant switch). Returns false after sending
 * 403 CSRF_INVALID when the token pair is missing or mismatched.
 */
async function sessionCookieCsrfGate(req: Request, res: Response): Promise<boolean> {
  const path = requestPath(req);
  const { ctx, viaCookie } = await resolveRequestSession(req);
  if (!ctx || !viaCookie) return true;
  if (!MUTATING.has(req.method)) return true;
  if (csrfExemptRoute(req.method, path)) return true;
  if (await developerKeyProvesRequest(req, req.method, path)) return true;
  const cookieTok = csrfCookieValue(req);
  const headerTok = csrfHeaderValue(req);
  if (!looksLikeCsrfToken(cookieTok) || !csrfTokensMatch(headerTok, cookieTok)) {
    csrfDeny(res, res.getHeader('X-Request-Id'));
    return false;
  }
  return true;
}

/** Role policy for first-party sessions. API keys are governed by scopes. */
export function roleCanAccess(role: Role, method: string, path: string): boolean {
  const m = method.toUpperCase();
  const mutating = MUTATING.has(m);
  if (role === 'Owner') return true;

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
  if (path === '/api/v1/auth/logout-all' && m === 'POST') return true;
  if (role === 'Viewer') return !mutating;
  // Unknown paths default to read-only for non-Owner roles (no default-open).
  return m === 'GET';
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
      // Session-cookie-authenticated mutating public routes that are not
      // pre-session (logout, tenant switch) still need the double-submit token.
      if (MUTATING.has(req.method) && !csrfExemptRoute(req.method, path)) {
        if (!(await sessionCookieCsrfGate(req, res))) return;
      }
      runWithContext({ tenantId: DEFAULT_TENANT_ID, authType: 'system' }, () => next());
      return;
    }

    // 1) First-party session (cookie channel first, header bearer second)
    const { token, ctx, viaCookie } = await resolveRequestSession(req);
    if (ctx) {
        // Double-submit CSRF gate for session-cookie-authenticated mutating
        // calls: the readable csrf_token cookie must be echoed verbatim in
        // X-CSRF-Token (constant-time compare). Developer API keys prove the
        // request themselves and are exempt; pre-session auth routes and
        // signed public webhook receivers never reach this branch.
        ensureCsrfCookie(req, res, cookieSecure());
        if (viaCookie && MUTATING.has(req.method) && !csrfExemptRoute(req.method, path) && !(await developerKeyProvesRequest(req, req.method, path))) {
          const cookieTok = csrfCookieValue(req);
          const headerTok = csrfHeaderValue(req);
          if (!looksLikeCsrfToken(cookieTok) || !csrfTokensMatch(headerTok, cookieTok)) {
            csrfDeny(res, traceId);
            return;
          }
        }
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
        void touchSession(ctx.sessionHash).catch(() => undefined);
        runWithContext(
          { tenantId: ctx.tenant.id, userId: ctx.user.id, role: ctx.role, authType: 'session', email: ctx.user.email },
          () => next()
        );
        return;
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

// ---------- trial access gate ----------

const TRIAL_EXPIRED_MESSAGE = 'Your 2-day trial has ended - upgrade to keep access';

function trialGateDeny(res: Response, traceId: unknown): void {
  res.status(403).json({
    error: TRIAL_EXPIRED_MESSAGE,
    code: 'UPGRADE_REQUIRED',
    reason: 'TRIAL_EXPIRED',
    trialExpired: true,
    traceId,
  });
}

function tenantHasActivePaidSubscription(state: { subscriptions?: Array<{ status?: string; planId?: string; currentPeriodEnd?: string }> }): boolean {
  const subs = state.subscriptions || [];
  return subs.some((s) => subscriptionKeepsAccess({ status: s.status, planId: s.planId, currentPeriodEnd: s.currentPeriodEnd }));
}

/**
 * Pricing-page trial access gate. After the 2-day trial expires a tenant
 * without an active paid subscription loses access to live collaboration:
 *   - free (Operator Exchange) tenants fall back to free-tier limits and only
 *     collaboration routes are gated per plan entitlements;
 *   - paid-plan tenants without an active subscription are gated on app routes
 *     while read-only state/health stay reachable.
 * Public surfaces (/auth/*, /billing/plans, /health, webhooks) are exempt, and
 * tenants that never trialled (demo/seeded) are untouched.
 */
export function trialAccessGate(req: Request, res: Response, next: NextFunction): void {
  const traceId = res.getHeader('X-Request-Id');
  try {
    const path = requestPath(req);
    if (!path.startsWith('/api/v1')) return next();
    if (isPublicApiRoute(req.method, path)) return next();
    if (path.startsWith('/api/v1/auth/')) return next();
    if (path.startsWith('/api/v1/webhooks')) return next();
    if (req.method === 'GET' && (path === '/api/v1/state' || path === '/api/v1/health')) return next();
    const tenantId = req.auth?.tenantId;
    if (!tenantId) return next();
    let state;
    try {
      state = loadState(tenantId);
    } catch {
      // Fail closed: a tenant partition that cannot load must never bypass the gate.
      res.status(503).json({ error: 'Tenant state is unavailable; access denied.', code: 'STATE_UNAVAILABLE', traceId });
      return;
    }
    const org = state?.organization;
    if (!org || !org.trialStartAt) return next();
    if (trialActive({ organization: org })) return next();
    // Ungated pre-trial access only inside a started trial window; a
    // future-dated trialStartAt is clamped to now by trialActive/trialStarted.
    if (!trialExpired({ organization: org }) && trialStarted({ organization: org })) return next();
    if (tenantHasActivePaidSubscription(state)) return next();
    const entitlements = effectivePlanEntitlements({ organization: org });
    const hasCollaboration =
      entitlements.features.some((f) => f.toLowerCase().includes('collaborative workspace'));
    const isCollaborationRoute = path.startsWith('/api/v1/workspaces');
    // Free-tier fallback: Operator Exchange is the entry plan even though it is
    // paid now, so an expired trial that fell back to it keeps read-only/app
    // access without demanding payment immediately (R9); only live collaboration
    // writes stay gated per plan entitlements.
    if (entitlements.monthlyPriceUsd === 0 || isEntryPlan(planIdFromOrgPlan(org.plan))) {
      // Free plan fallback: keep free-tier access, gate live collaboration per entitlements.
      // Read-only workspace views stay reachable so expired trials can see their data.
      if (isCollaborationRoute && !hasCollaboration && req.method !== 'GET') return trialGateDeny(res, traceId);
      return next();
    }
    // Paid plan without an active subscription after trial expiry.
    if (isCollaborationRoute && !hasCollaboration) return trialGateDeny(res, traceId);
    return trialGateDeny(res, traceId);
  } catch {
    return next();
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
  const mutating = MUTATING.has(m);
  const p = path.replace(/^\/api\/v1/, '');
  if (p === '/openapi.json' || p === '/state' || p.startsWith('/events') || p === '/catalog') {
    return null;
  }
  if (p.startsWith('/billing')) return m === 'GET' ? 'billing:read' : 'billing:write';
  if (p.startsWith('/emails')) return m === 'GET' ? 'emails:read' : 'emails:admin';
  if (p.startsWith('/search')) return m === 'GET' ? 'search:read' : 'search:write';
  if (p.startsWith('/storage')) return m === 'GET' ? 'storage:read' : 'workspaces:write';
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
  if (p.startsWith('/workspaces') || p.startsWith('/delegations')) return m === 'GET' ? 'workspaces:read' : 'workspaces:write';
  if (p.startsWith('/executions') || p.startsWith('/artifacts')) return 'executions:read';
  if (p.startsWith('/evidence') || p.startsWith('/evaluators')) return 'evidence:write';
  if (p.startsWith('/verification')) return m === 'GET' ? 'verification:read' : 'evidence:write';
  if (p.startsWith('/reputation')) return 'reputation:read';
  if (p.startsWith('/payments')) return m === 'GET' ? 'payments:read' : 'payments:write';
  if (p.startsWith('/developers')) return 'developers:admin';
  if (p.startsWith('/disputes')) return 'disputes:write';
  if (p.startsWith('/operations')) return 'operations:read';
  // Default-deny for developer keys on privileged surfaces that carry no
  // consumer scope: admin, org membership, evals, exports, notifications,
  // saved searches and agent maintenance. Sessions keep roleCanAccess.
  if (p.startsWith('/admin')) return 'admin:all';
  if (/\/members(\/|$)/.test(p) && mutating) return 'org:members:admin';
  if (p.startsWith('/evals') || p.startsWith('/export')) return 'admin:all';
  if (m !== 'GET' && (p.startsWith('/notifications') || p.startsWith('/saved-searches'))) return 'notifications:write';
  if ((m === 'PATCH' || m === 'DELETE') && p.startsWith('/agents')) return 'agents:write';
  if (p.startsWith('/organization') && mutating) return 'org:admin';
  return null;
}

interface ApiKeyScopeError { status: number; error: string; code: string }

/**
 * Pure scope/privilege gate shared by the API-key branch and the CSRF
 * exemption: a developer key that would authorize this request proves intent,
 * so session-authenticated calls carrying it skip the double-submit check.
 * Metering/audit side effects stay in authenticateApiKey only.
 */
function apiKeyScopeError(
  found: { key: { name: string; scopes: string[] } },
  method: string,
  path: string
): ApiKeyScopeError | null {
  const scope = requiredScopeForRequest(method, path);
  const wildcard = found.key.scopes.includes('*');
  if (scope && !found.key.scopes.includes(scope) && !wildcard) {
    return {
      status: 403,
      error: `API key "${found.key.name}" does not include the required scope "${scope}".`,
      code: 'INSUFFICIENT_SCOPE',
    };
  }
  // Privileged surfaces stay closed to developer keys even under a wildcard
  // scope: org membership, admin, evals/exports and billing mutations are
  // first-party session actions.
  const privileged =
    (/\/members(\/|$)/.test(path.replace(/^\/api\/v1/, '')) && MUTATING.has(method.toUpperCase())) ||
    /^\/api\/v1\/admin\//.test(path) ||
    /^\/api\/v1\/(evals|export)\//.test(path);
  if (privileged && !found.key.scopes.includes('admin:all')) {
    return {
      status: 403,
      error: `API key "${found.key.name}" cannot perform privileged platform actions. Sign in as an Owner or Security Officer.`,
      code: 'API_KEY_ROLE_DENIED',
    };
  }
  return null;
}

export async function authenticateApiKey(rawKey: string, method: string, path: string): Promise<ApiKeyAuthResult> {
  const presentedHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const found = findApiKeyByHash(presentedHash);
  if (!found) {
    return { ok: false, status: 401, error: 'Invalid or revoked API key. Mint a new scoped key in the Developer portal.', code: 'INVALID_API_KEY' };
  }
  const scopeError = apiKeyScopeError(found, method, path);
  if (scopeError) {
    return { ok: false as const, ...scopeError };
  }
  const scope = requiredScopeForRequest(method, path);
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
        return { ok: false as const, status: 402, error: err.message, code: err.code || 'PAYMENT_REQUIRED' };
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
