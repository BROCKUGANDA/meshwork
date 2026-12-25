/**
 * Authentication & public catalog routes.
 */

import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { summarizeEconomicValue } from '../domain/engine';
import type { PublicMetrics } from '../domain/types';
import {
  AuthError,
  clearSessionCookie,
  cookieSecure,
  demoLogin,
  getSessionByToken,
  initAuth,
  isDemoLoginEnabled,
  listUserMemberships,
  loginAccount,
  parseCookies,
  registerAccount,
  requestPasswordReset,
  resetPassword,
  resolveRequestSession,
  revokeAllSessionsForUser,
  revokeSessionToken,
  SESSION_COOKIE,
  sessionCookieName,
  setSessionCookie,
  touchSession,
  switchTenantForContext,
  type AuthContext,
} from './auth';
import { registerSsoRoutes, ssoConfiguration } from './sso';
import { getGlobalMarketplace, listTenantStates } from './store';

interface AuthRouteHelpers {
  sendError: (res: Response, status: number, error: string, code: string) => void;
}

export function buildPublicMetrics(): PublicMetrics {
  const states = listTenantStates().map((t) => t.state);
  const agents = getGlobalMarketplace()?.agents || states[0]?.agents || [];
  const tasks = states.flatMap((s) => s.tasks);
  const contracts = states.flatMap((s) => s.contracts);
  const value = summarizeEconomicValue(tasks, contracts);
  const completedTasks = tasks.filter((t) => t.status === 'completed').length;
  const openTasks = tasks.filter((t) => ['published', 'matching', 'in_negotiation'].includes(t.status)).length;
  const verifiedAgents = agents.filter((a) => a.verificationStatus === 'verified').length;
  const avgCompletion =
    agents.length > 0 ? Math.round((agents.reduce((sum, a) => sum + a.completionRate, 0) / agents.length) * 10) / 10 : 0;
  const avgDispute =
    agents.length > 0 ? Math.round((agents.reduce((sum, a) => sum + a.disputeRate, 0) / agents.length) * 10) / 10 : 0;
  return {
    activeAgents: agents.length,
    verifiedAgents,
    openTasks,
    completedAssignments: completedTasks + agents.reduce((sum, a) => sum + a.completedAssignments, 0),
    settledVolumeUsd: value.settledVolumeUsd,
    bookedVolumeUsd: value.bookedVolumeUsd,
    estimatedVolumeUsd: value.estimatedVolumeUsd,
    avgCompletionRate: avgCompletion,
    disputeRate: avgDispute,
    protocolsSupported: 4,
  };
}

async function authPayload(ctx: AuthContext) {
  const memberships = await listUserMemberships(ctx.user.id);
  return {
    authenticated: true as const,
    user: { id: ctx.user.id, name: ctx.user.name, email: ctx.user.email },
    tenant: { id: ctx.tenant.id, name: ctx.tenant.name, plan: ctx.tenant.plan },
    role: ctx.role,
    membership: {
      tenantId: ctx.membership.tenantId,
      role: ctx.membership.role,
      department: ctx.membership.department,
      approvalLimitUsd: ctx.membership.approvalLimitUsd,
    },
    memberships: memberships.map((m) => ({
      tenantId: m.tenantId,
      tenantName: m.tenantName,
      role: m.role,
    })),
    config: {
      demoLoginEnabled: isDemoLoginEnabled(),
      ssoEnabled: ssoConfiguration().configured,
      ssoProviderName: ssoConfiguration().providerName,
    },
  };
}

export function registerAuthRoutes(app: Express, helpers: AuthRouteHelpers): void {
  const { sendError } = helpers;

  app.get('/api/v1/auth/config', (_req, res) => {
    const sso = ssoConfiguration();
    res.json({
      demoLoginEnabled: isDemoLoginEnabled(),
      registrationEnabled: true,
      ssoEnabled: sso.configured,
      ssoProviderName: sso.providerName,
    });
  });

  app.get('/api/v1/auth/me', async (req: Request, res: Response) => {
    try {
      const resolved = await resolveRequestSession(req);
      const ctx = resolved.ctx;
      if (!ctx) {
        const sso = ssoConfiguration();
        res.json({
          authenticated: false as const,
          config: {
            demoLoginEnabled: isDemoLoginEnabled(),
            ssoEnabled: sso.configured,
            ssoProviderName: sso.providerName,
          },
        });
        return;
      }
      void touchSession(ctx.sessionHash).catch(() => undefined);
      res.json(await authPayload(ctx));
    } catch (err) {
      console.error('[auth] /me error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Unable to resolve session.', 'AUTH_INTERNAL_ERROR');
    }
  });

  app.post('/api/v1/auth/register', async (req: Request, res: Response) => {
    const schema = z.object({
      name: z.string().trim().min(2).max(80),
      email: z.string().email(),
      password: z.string().min(10).max(200),
      organizationName: z.string().trim().min(2).max(100),
    });
    const parsed = schema.safeParse(req.body);
    // Zod wording stays server-side: API callers get one friendly sentence per
    // failed field group, never raw issue text like "Too small: expected string...".
    if (!parsed.success) return sendError(res, 400, 'Please check the registration details.', 'VALIDATION_ERROR');
    try {
      const result = await registerAccount({ ...parsed.data, userAgent: req.header('user-agent') });
      setSessionCookie(res, result.token, result.expiresAt);
      res.status(201).json(await authPayload(result.context));
    } catch (err) {
      if (err instanceof AuthError) return sendError(res, err.status, err.message, err.code);
      console.error('[auth] register error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Unable to create your account right now.', 'AUTH_INTERNAL_ERROR');
    }
  });

  app.post('/api/v1/auth/forgot-password', async (req: Request, res: Response) => {
    const schema = z.object({ email: z.string().email() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Please enter a valid email address.', 'VALIDATION_ERROR');
    try {
      await requestPasswordReset(parsed.data.email);
      // One friendly sentence for every outcome: account existence is never revealed.
      res.json({ ok: true, message: 'If an account exists for that email, a reset link has been sent.' });
    } catch (err) {
      console.error('[auth] forgot-password error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Unable to request a password reset right now.', 'AUTH_INTERNAL_ERROR');
    }
  });

  app.post('/api/v1/auth/reset-password', async (req: Request, res: Response) => {
    const schema = z.object({ token: z.string().min(16), password: z.string().min(10).max(200) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Please enter a new password.', 'VALIDATION_ERROR');
    try {
      const outcome = await resetPassword(parsed.data.token, parsed.data.password);
      if (!outcome.ok) {
        if (outcome.reason === 'WEAK_PASSWORD') {
          return sendError(res, 400, 'Please choose a stronger password - at least 10 characters with a letter and a number.', 'WEAK_PASSWORD');
        }
        return sendError(res, 400, 'This password reset link is invalid or has already been used - request a new one.', 'INVALID_RESET_TOKEN');
      }
      res.json({ ok: true, message: 'Your password was reset. Sign in with your new password.' });
    } catch (err) {
      console.error('[auth] reset-password error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Unable to reset your password right now.', 'AUTH_INTERNAL_ERROR');
    }
  });

  app.post('/api/v1/auth/login', async (req: Request, res: Response) => {
    const schema = z.object({
      email: z.string().email(),
      password: z.string().min(1).max(200),
      tenantId: z.string().min(2).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Enter a valid email and password.', 'VALIDATION_ERROR');
    try {
      const result = await loginAccount({ ...parsed.data, userAgent: req.header('user-agent') });
      setSessionCookie(res, result.token, result.expiresAt);
      res.json(await authPayload(result.context));
    } catch (err) {
      if (err instanceof AuthError) return sendError(res, err.status, err.message, err.code);
      console.error('[auth] login error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Unable to sign in right now.', 'AUTH_INTERNAL_ERROR');
    }
  });

  app.post('/api/v1/auth/demo', async (req: Request, res: Response) => {
    try {
      const result = await demoLogin(req.header('user-agent'));
      setSessionCookie(res, result.token, result.expiresAt);
      res.json(await authPayload(result.context));
    } catch (err) {
      if (err instanceof AuthError) return sendError(res, err.status, err.message, err.code);
      console.error('[auth] demo error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Unable to start the demo workspace.', 'AUTH_INTERNAL_ERROR');
    }
  });

  app.post('/api/v1/auth/logout', async (req: Request, res: Response) => {
    try {
      // Logout is scoped to the caller's own session: only the cookie-bound
      // session may be revoked, so a stolen header bearer cannot kill another
      // user's session.
      const cookies = parseCookies(req.headers.cookie);
      const secure = cookieSecure();
      const hostName = sessionCookieName(secure);
      const cookieToken = cookies[hostName] || cookies[SESSION_COOKIE] || null;
      if (cookieToken) {
        const ctx = cookieToken ? await getSessionByToken(cookieToken) : null;
        if (ctx) await revokeSessionToken(cookieToken);
      }
    } catch {
      /* best effort */
    }
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.post('/api/v1/auth/logout-all', async (req: Request, res: Response) => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const secure = cookieSecure();
      const hostName = sessionCookieName(secure);
      const cookieToken = cookies[hostName] || cookies[SESSION_COOKIE] || null;
      const ctx = cookieToken ? await getSessionByToken(cookieToken) : null;
      if (!ctx) return sendError(res, 401, 'Sign in first.', 'AUTH_REQUIRED');
      await revokeAllSessionsForUser(ctx.user.id);
      clearSessionCookie(res);
      res.json({ ok: true, revokedAll: true });
    } catch (err) {
      if (err instanceof AuthError) return sendError(res, err.status, err.message, err.code);
      console.error('[auth] logout-all error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Unable to sign out everywhere.', 'AUTH_INTERNAL_ERROR');
    }
  });

  app.post('/api/v1/auth/switch-tenant', async (req: Request, res: Response) => {
    const parsed = z.object({ tenantId: z.string().min(2) }).safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'tenantId is required.', 'VALIDATION_ERROR');
    try {
      const resolved = await resolveRequestSession(req);
      const ctx = resolved.ctx;
      if (!ctx) return sendError(res, 401, 'Sign in first.', 'AUTH_REQUIRED');
      const result = await switchTenantForContext(ctx, parsed.data.tenantId, req.header('user-agent'));
      if (resolved.token) await revokeSessionToken(resolved.token);
      setSessionCookie(res, result.token, result.expiresAt);
      res.json(await authPayload(result.context));
    } catch (err) {
      if (err instanceof AuthError) return sendError(res, err.status, err.message, err.code);
      console.error('[auth] switch-tenant error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Unable to switch organization.', 'AUTH_INTERNAL_ERROR');
    }
  });

  // Public landing catalog (no tenant-private data)
  app.get('/api/v1/catalog', (_req, res) => {
    const global = getGlobalMarketplace();
    const states = listTenantStates();
    const agents = global?.agents || states[0]?.state.agents || [];
    const categories = global?.categories || states[0]?.state.categories || [];
    res.json({
      categories,
      metrics: buildPublicMetrics(),
      agentsCount: agents.length,
    });
  });

  registerSsoRoutes(app, helpers);

  // Called during server startup
  void initAuth;
}
