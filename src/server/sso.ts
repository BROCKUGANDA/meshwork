/**
 * OIDC Single Sign-On (Authorization Code + PKCE) for enterprise deployments.
 *
 * Configure:
 *   OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET,
 *   OIDC_REDIRECT_URI (default ${APP_URL}/api/v1/auth/sso/callback),
 *   OIDC_SCOPES (default "openid email profile"), OIDC_PROVIDER_NAME,
 *   SSO_ALLOWED_DOMAINS (optional comma separated email domains)
 */

import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import {
  AuthError,
  consumeOidcState,
  extractSessionToken,
  getSessionByToken,
  provisionSsoUser,
  resolveRequestSession,
  saveOidcState,
  setSessionCookie,
} from './auth';
import { orgPlanHasFeature, upgradeRequiredMessage } from '../domain/billing';

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
}

let discoveryCache: { issuer: string; discovery: OidcDiscovery; fetchedAt: number } | null = null;
let jwksCache: { uri: string; jwks: ReturnType<typeof createRemoteJWKSet> } | null = null;

function appUrl(): string {
  return (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

export function ssoConfiguration() {
  const issuer = (process.env.OIDC_ISSUER_URL || '').trim().replace(/\/+$/, '');
  const clientId = (process.env.OIDC_CLIENT_ID || '').trim();
  const clientSecret = (process.env.OIDC_CLIENT_SECRET || '').trim();
  const configured = Boolean(issuer && clientId && clientSecret);
  return {
    configured,
    issuer,
    clientId,
    clientSecret,
    providerName: (process.env.OIDC_PROVIDER_NAME || 'Single sign-on').trim(),
    redirectUri: (process.env.OIDC_REDIRECT_URI || `${appUrl()}/api/v1/auth/sso/callback`).trim(),
    scopes: (process.env.OIDC_SCOPES || 'openid email profile').trim(),
  };
}

function normalizeIssuer(raw: string): string {
  return (raw || '').trim().replace(/\/+$/, '');
}

async function getDiscovery(issuer: string): Promise<OidcDiscovery> {
  const normalized = normalizeIssuer(issuer);
  if (discoveryCache && normalizeIssuer(discoveryCache.issuer) === normalized && Date.now() - discoveryCache.fetchedAt < 10 * 60_000) {
    return discoveryCache.discovery;
  }
  const res = await fetch(`${normalized}/.well-known/openid-configuration`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`OIDC discovery failed (HTTP ${res.status}).`);
  const discovery = (await res.json()) as OidcDiscovery;
  if (!discovery.authorization_endpoint || !discovery.token_endpoint || !discovery.jwks_uri) {
    throw new Error('OIDC discovery document is missing required endpoints.');
  }
  // F18: the discovery document's issuer must match the configured issuer, and
  // tokens are verified against the configured issuer, not the document's.
  if (normalizeIssuer(discovery.issuer) !== normalized) {
    throw new Error('OIDC discovery issuer does not match the configured issuer.');
  }
  discoveryCache = { issuer: normalized, discovery, fetchedAt: Date.now() };
  return discovery;
}

function getJwks(uri: string) {
  if (jwksCache && jwksCache.uri === uri) return jwksCache.jwks;
  // Refresh promptly when an unknown key id appears (IdP key rotation), while
  // still coalescing remote JWKS fetches to avoid request storms.
  const jwks = createRemoteJWKSet(new URL(uri), { cooldownDuration: 5000, timeoutDuration: 8000 });
  jwksCache = { uri, jwks };
  return jwks;
}

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function safeRedirectTarget(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '/app/overview';
  if (!raw.startsWith('/') || raw.startsWith('//')) return '/app/overview';
  return raw;
}

export function registerSsoRoutes(app: Express, helpers: { sendError: (res: Response, status: number, error: string, code: string) => void }): void {
  app.get('/api/v1/auth/sso/start', async (req: Request, res: Response) => {
    const cfg = ssoConfiguration();
    if (!cfg.configured) {
      return helpers.sendError(res, 503, 'Single sign-on is not configured for this deployment.', 'SSO_NOT_CONFIGURED');
    }
    try {
      const discovery = await getDiscovery(cfg.issuer);
      const state = crypto.randomBytes(24).toString('hex');
      const nonce = crypto.randomBytes(24).toString('hex');
      const codeVerifier = base64url(crypto.randomBytes(48));
      const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());
      const redirectTo = safeRedirectTarget(typeof req.query.redirect === 'string' ? req.query.redirect : undefined);
      const startToken = extractSessionToken(req);
      const startCtx = startToken ? await getSessionByToken(startToken) : null;
      // SSO / RBAC governance is a plan entitlement: a signed-in member whose org
      // plan lacks ssoRbac is refused before any provider redirect.
      if (
        startCtx?.tenant?.plan &&
        !orgPlanHasFeature(
          {
            organization: {
              plan: startCtx.tenant.plan,
              trialStartAt: startCtx.tenant.trialStartAt,
              trialEndsAt: startCtx.tenant.trialEndsAt,
            },
          },
          'ssoRbac'
        )
      ) {
        return helpers.sendError(res, 403, upgradeRequiredMessage('ssoRbac'), 'UPGRADE_REQUIRED');
      }
      const binding = startCtx ? startCtx.sessionHash : null;
      await saveOidcState({ state, nonce, codeVerifier, redirectTo, binding });
      const authorize = new URL(discovery.authorization_endpoint);
      authorize.searchParams.set('response_type', 'code');
      authorize.searchParams.set('client_id', cfg.clientId);
      authorize.searchParams.set('redirect_uri', cfg.redirectUri);
      authorize.searchParams.set('scope', cfg.scopes);
      authorize.searchParams.set('state', state);
      authorize.searchParams.set('nonce', nonce);
      authorize.searchParams.set('code_challenge', codeChallenge);
      authorize.searchParams.set('code_challenge_method', 'S256');
      res.redirect(authorize.toString());
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to start SSO.';
      res.redirect(`/login?sso_error=${encodeURIComponent(message)}`);
    }
  });

  app.get('/api/v1/auth/sso/callback', async (req: Request, res: Response) => {
    const cfg = ssoConfiguration();
    if (!cfg.configured) return helpers.sendError(res, 503, 'Single sign-on is not configured for this deployment.', 'SSO_NOT_CONFIGURED');
    const q = (req.query || {}) as Record<string, unknown>;
    const body = (req.body || {}) as Record<string, unknown>;
    const firstString = (a: unknown, b: unknown): string => (typeof a === 'string' && a ? a : typeof b === 'string' ? b : '');
    const code = firstString(q.code, body.code);
    const state = firstString(q.state, body.state);
    const error = firstString(q.error, body.error);
    if (error) return res.redirect(`/login?sso_error=${encodeURIComponent(error)}`);
    if (!code || !state) return res.redirect('/login?sso_error=Missing%20authorization%20code');
    try {
      const saved = await consumeOidcState(state);
      if (!saved) throw new Error('SSO state is invalid or expired. Please try again.');
      const current = await resolveRequestSession(req);
      const currentBinding = current.ctx ? current.ctx.sessionHash : null;
      if (saved.binding !== currentBinding) {
        throw new Error('SSO state is not bound to this browser session. Please try signing in again.');
      }
      const currentTenantPlan = current.ctx?.tenant?.plan;
      if (
        currentTenantPlan &&
        !orgPlanHasFeature(
          {
            organization: {
              plan: currentTenantPlan,
              trialStartAt: current.ctx?.tenant?.trialStartAt,
              trialEndsAt: current.ctx?.tenant?.trialEndsAt,
            },
          },
          'ssoRbac'
        )
      ) {
        return helpers.sendError(res, 403, upgradeRequiredMessage('ssoRbac'), 'UPGRADE_REQUIRED');
      }
      const discovery = await getDiscovery(cfg.issuer);
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: cfg.redirectUri,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code_verifier: saved.codeVerifier,
      });
      const tokenRes = await fetch(discovery.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
        signal: AbortSignal.timeout(12_000),
      });
      const tokenJson = (await tokenRes.json().catch(() => ({}))) as { id_token?: string; error_description?: string; error?: string };
      if (!tokenRes.ok || !tokenJson.id_token) {
        throw new Error(tokenJson.error_description || tokenJson.error || `Token exchange failed (HTTP ${tokenRes.status}).`);
      }
      const jwks = getJwks(discovery.jwks_uri);
      const { payload } = await jwtVerify(tokenJson.id_token, jwks, {
        issuer: normalizeIssuer(cfg.issuer),
        audience: cfg.clientId,
        algorithms: ['RS256', 'ES256'],
        requiredClaims: ['exp', 'sub'],
        clockTolerance: 30,
        maxTokenAge: 3600,
      });
      if (payload.nonce !== saved.nonce) {
        throw new Error('SSO nonce mismatch. Please try signing in again.');
      }
      const email = typeof payload.email === 'string' ? payload.email : '';
      if (!email) throw new Error('SSO provider did not return an email address.');
      if (payload.email_verified !== true && (process.env.SSO_ALLOW_UNVERIFIED_EMAIL || '').toLowerCase() !== 'true') {
        throw new Error('SSO provider email is not verified. Sign in with a verified email address.');
      }
      const name = typeof payload.name === 'string' ? payload.name : typeof payload.preferred_username === 'string' ? payload.preferred_username : email;
      const org = typeof payload.org === 'string' ? payload.org : typeof payload.organization === 'string' ? payload.organization : undefined;
      const subject = typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
      if (!subject) throw new Error('SSO provider did not return a subject identifier.');
      const session = await provisionSsoUser({
        email,
        name,
        subject,
        issuer: normalizeIssuer(cfg.issuer),
        organizationName: org,
        userAgent: req.header('user-agent'),
      });
      setSessionCookie(res, session.token, session.expiresAt);
      res.redirect(safeRedirectTarget(saved.redirectTo));
    } catch (err) {
      const message = err instanceof AuthError ? err.message : err instanceof Error ? err.message : 'SSO sign-in failed.';
      res.redirect(`/login?sso_error=${encodeURIComponent(message)}`);
    }
  });
}
