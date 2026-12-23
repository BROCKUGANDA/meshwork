#!/usr/bin/env node
/**
 * Reset the demo tenant to the clean seed state.
 *
 * Usage:
 *   SMOKE_BASE_URL=http://localhost:4331 node scripts/reset-demo.mjs
 *
 * Logs in with the demo account (DEMO_LOGIN_EMAIL / DEMO_LOGIN_PASSWORD) and
 * calls POST /api/v1/admin/reset-demo with the session cookie.
 */

const BASE = (process.env.SMOKE_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const EMAIL = process.env.DEMO_LOGIN_EMAIL || 'c.bennett@meridian-fs.example';
const PASSWORD = process.env.DEMO_LOGIN_PASSWORD || 'Meshwork!2026';

const login = await fetch(`${BASE}/api/v1/auth/demo`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
});
const body = await login.json().catch(() => ({}));
if (!login.ok) {
  console.error(`Demo login failed (${login.status}): ${body.error || 'unknown error'}`);
  process.exit(1);
}
const setCookies = typeof login.headers.getSetCookie === 'function' ? login.headers.getSetCookie() : [];
let cookie = '';
for (const raw of setCookies) {
  const m = raw.match(/mw_session=[^;]+/);
  if (m) cookie = m[0];
}
if (!cookie) {
  console.error('Demo login did not return a mw_session cookie.');
  process.exit(1);
}
const reset = await fetch(`${BASE}/api/v1/admin/reset-demo`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Cookie: cookie },
  body: '{}',
});
const resetBody = await reset.json().catch(() => ({}));
if (!reset.ok) {
  console.error(`Reset failed (${reset.status}): ${resetBody.error || 'unknown error'}`);
  process.exit(1);
}
console.log(`Demo state reset: ${resetBody.agents} agents, ${resetBody.tasks} tasks.`);
