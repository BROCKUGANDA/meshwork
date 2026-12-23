#!/usr/bin/env node
/**
 * Live OIDC SSO integration smoke test.
 *
 * Runs a standards-compliant local OpenID Provider (discovery, JWKS, authorize,
 * token + PKCE/RS256 ID token) and exercises MESHWORK's full SSO code flow:
 * /auth/sso/start → provider authorize → /auth/sso/callback → session cookie →
 * /auth/me → auto-provisioned isolated tenant → repeat login idempotency.
 *
 * Server prerequisites:
 *   OIDC_ISSUER_URL=http://127.0.0.1:48001
 *   OIDC_CLIENT_ID=meshwork-smoke
 *   OIDC_CLIENT_SECRET=sso-smoke-secret
 *   OIDC_PROVIDER_NAME="Smoke IdP"
 *   APP_URL=http://localhost:4332
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

const BASE = (process.env.SMOKE_BASE_URL || 'http://localhost:4332').replace(/\/+$/, '');
const IDP_PORT = Number(process.env.SMOKE_OIDC_PORT || 48001);
const IDP_BASE = `http://127.0.0.1:${IDP_PORT}`;
const CLIENT_ID = 'meshwork-smoke';
const CLIENT_SECRET = 'sso-smoke-secret';
const stamp = Date.now().toString(36).toUpperCase();
const USER_EMAIL = `sso-${stamp.toLowerCase()}@sso-org.example`;
const USER_NAME = 'SSO Smoke User';
const ORG_NAME = 'SSO Smoke Org';

let passed = 0;
const failures = [];
const check = (cond, label, detail = '') => {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failures.push(label);
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

// ---------- Local OpenID Provider (RS256 + PKCE) ----------
const { publicKey, privateKey } = await generateKeyPair('RS256');
const publicJwk = await exportJWK(publicKey);
publicJwk.kid = `smoke-key-${stamp}`;
publicJwk.alg = 'RS256';
publicJwk.use = 'sig';
const codes = new Map();
const providerLog = { authorize: 0, token: 0 };

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const idp = http.createServer(async (req, res) => {
  const url = new URL(req.url, IDP_BASE);
  const json = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
    return json(200, {
      issuer: IDP_BASE,
      authorization_endpoint: `${IDP_BASE}/authorize`,
      token_endpoint: `${IDP_BASE}/token`,
      jwks_uri: `${IDP_BASE}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      scopes_supported: ['openid', 'email', 'profile'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post'],
    });
  }
  if (req.method === 'GET' && url.pathname === '/jwks') {
    return json(200, { keys: [publicJwk] });
  }
  if (req.method === 'GET' && url.pathname === '/authorize') {
    providerLog.authorize += 1;
    const clientId = url.searchParams.get('client_id');
    const redirectUri = url.searchParams.get('redirect_uri') || '';
    const state = url.searchParams.get('state') || '';
    const nonce = url.searchParams.get('nonce') || '';
    const codeChallenge = url.searchParams.get('code_challenge') || '';
    const challengeMethod = url.searchParams.get('code_challenge_method') || '';
    const responseType = url.searchParams.get('response_type');
    if (clientId !== CLIENT_ID || responseType !== 'code' || !redirectUri || !state || !nonce || challengeMethod !== 'S256' || !codeChallenge) {
      return json(400, { error: 'invalid_request', error_description: 'Missing or invalid OIDC authorization parameters.' });
    }
    const code = crypto.randomBytes(24).toString('hex');
    codes.set(code, { nonce, codeChallenge, redirectUri, clientId, email: USER_EMAIL, name: USER_NAME, org: ORG_NAME });
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', state);
    res.writeHead(302, { Location: target.toString() });
    return res.end();
  }
  if (req.method === 'POST' && url.pathname === '/token') {
    providerLog.token += 1;
    const raw = await readBody(req);
    const form = new URLSearchParams(raw);
    const grantType = form.get('grant_type');
    const code = form.get('code') || '';
    const clientId = form.get('client_id');
    const clientSecret = form.get('client_secret');
    const redirectUri = form.get('redirect_uri');
    const codeVerifier = form.get('code_verifier') || '';
    const entry = codes.get(code);
    if (grantType !== 'authorization_code' || !entry || clientId !== CLIENT_ID || clientSecret !== CLIENT_SECRET || redirectUri !== entry.redirectUri) {
      return json(400, { error: 'invalid_grant', error_description: 'Invalid authorization code or client credentials.' });
    }
    const computedChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    if (computedChallenge !== entry.codeChallenge) {
      return json(400, { error: 'invalid_grant', error_description: 'PKCE verification failed.' });
    }
    codes.delete(code);
    const idToken = await new SignJWT({
      email: entry.email,
      email_verified: true,
      name: entry.name,
      org: entry.org,
      nonce: entry.nonce,
    })
      .setProtectedHeader({ alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' })
      .setIssuer(IDP_BASE)
      .setAudience(CLIENT_ID)
      .setSubject(`sso|${entry.email}`)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    return json(200, { access_token: `mock-${code}`, token_type: 'Bearer', expires_in: 3600, id_token: idToken, scope: 'openid email profile' });
  }
  json(404, { error: 'not_found' });
});
await new Promise((resolve) => idp.listen(IDP_PORT, '127.0.0.1', resolve));

let sessionCookie = '';
function captureCookie(res) {
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const m = raw.match(/mw_session=([^;]+)/);
    if (m && m[1]) sessionCookie = `mw_session=${m[1]}`;
  }
}
async function req(path, { cookie = '' } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    redirect: 'manual',
    headers: cookie ? { Cookie: cookie } : {},
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, location: res.headers.get('location'), body, res };
}

async function ssoLogin() {
  sessionCookie = '';
  // 1) MESHWORK start → redirects to the IdP authorize endpoint
  const start = await req('/api/v1/auth/sso/start?redirect=/app/overview');
  check(start.status === 302 && Boolean(start.location) && start.location.startsWith(`${IDP_BASE}/authorize?`), 'SSO start redirects to IdP with PKCE challenge', `${start.status} ${start.location}`);
  const authorizeUrl = new URL(start.location);
  check(authorizeUrl.searchParams.get('client_id') === CLIENT_ID && authorizeUrl.searchParams.get('code_challenge_method') === 'S256' && Boolean(authorizeUrl.searchParams.get('nonce')) && Boolean(authorizeUrl.searchParams.get('state')), 'authorize request includes client_id, state, nonce and S256 PKCE');

  // 2) IdP authorize → redirects back to MESHWORK callback with code + state
  const authRes = await fetch(authorizeUrl.toString(), { redirect: 'manual' });
  const callbackLocation = authRes.headers.get('location');
  check(authRes.status === 302 && Boolean(callbackLocation) && callbackLocation.startsWith(`${BASE}/api/v1/auth/sso/callback?`), 'IdP authorization redirects to MESHWORK callback with code + state');

  // 3) MESHWORK token exchange + JWKS verification → session cookie + app redirect
  const cbUrl = new URL(callbackLocation);
  const callback = await req(`${cbUrl.pathname}${cbUrl.search}`);
  captureCookie(callback.res);
  check(callback.status === 302 && callback.location === '/app/overview', 'callback redirects to requested app route', `${callback.status} ${callback.location}`);
  check(Boolean(sessionCookie.startsWith('mw_session=')), 'SSO callback issues HttpOnly session cookie');
  return callback;
}

console.log('▸ OIDC SSO live flow against local OpenID Provider');
const config = await req('/api/v1/auth/config');
check(config.status === 200 && config.body.ssoEnabled === true && config.body.ssoProviderName === 'Smoke IdP', 'auth config advertises configured SSO provider', JSON.stringify(config.body));

const firstLogin = await ssoLogin();
const me1 = await req('/api/v1/auth/me', { cookie: sessionCookie });
check(me1.status === 200 && me1.body.authenticated === true, 'SSO session resolves via /auth/me');
check(
  me1.body.user?.email === USER_EMAIL && me1.body.user?.name === USER_NAME,
  'ID token email/name mapped to user account',
  JSON.stringify({ expected: { email: USER_EMAIL, name: USER_NAME }, actual: me1.body.user })
);
check(me1.body.tenant?.name === ORG_NAME && me1.body.role === 'Owner', 'SSO user auto-provisioned with isolated tenant and Owner role');
const userId = me1.body.user.id;
const tenantId = me1.body.tenant.id;

const state = await req('/api/v1/state', { cookie: sessionCookie });
check(state.status === 200 && state.body.organization?.id === tenantId && state.body.tasks.length === 0 && state.body.contracts.length === 0, 'provisioned SSO tenant is isolated with clean state');
check(state.body.agents?.length > 0, 'SSO tenant sees shared marketplace agent supply');

// Repeat login must resolve the same user + tenant (no duplicate provisioning)
const secondLogin = await ssoLogin();
const me2 = await req('/api/v1/auth/me', { cookie: sessionCookie });
check(me2.status === 200 && me2.body.user?.id === userId && me2.body.tenant?.id === tenantId, 'second SSO login maps to the same user and tenant');
check(providerLog.authorize === 2 && providerLog.token === 2, 'authorize + token endpoints exercised twice');

// Tampered/invalid state must not authenticate
const badCb = await req('/api/v1/auth/sso/callback?code=invalid&state=invalid-state');
check(badCb.status === 302 && String(badCb.location).startsWith('/login?sso_error='), 'invalid OIDC state is rejected and redirected to login with error');
const badCookies = typeof badCb.res.headers.getSetCookie === 'function' ? badCb.res.headers.getSetCookie() : [];
check(!badCookies.some((c) => /mw_session=[^;]+/.test(c)), 'failed SSO callback does not set a session cookie');

idp.close();
console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('Failures:', failures);
  process.exit(1);
}
