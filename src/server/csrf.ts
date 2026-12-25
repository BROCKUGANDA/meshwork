
import crypto from 'crypto';
import type { Request, Response } from 'express';

/**
 * Double-submit CSRF protection for session-cookie authenticated mutating
 * /api/v1 requests.
 *
 * On session authentication the control plane issues a readable `csrf_token`
 * cookie (random, not HttpOnly so first-party JavaScript can echo it). Mutating
 * requests that are authenticated by the session cookie must repeat the exact
 * same value in the `X-CSRF-Token` header; the two are compared in constant
 * time. Developer API-key (Bearer) requests are exempt because the key itself
 * is the proof of intent, and signed public webhook receivers never carry a
 * session cookie channel.
 */

export const CSRF_COOKIE = 'csrf_token';
export const CSRF_HEADER = 'x-csrf-token';

const TOKEN_BYTES = 32;
/** Aligned with the 7-day session TTL so the pair expires together. */
const CSRF_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export function newCsrfToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString('hex');
}

export function looksLikeCsrfToken(value: string | null | undefined): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

function cookieValue(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key !== name) continue;
    try {
      return decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

export function csrfCookieValue(req: Request): string | null {
  return cookieValue(req, CSRF_COOKIE);
}

export function csrfHeaderValue(req: Request): string | null {
  const raw = req.header(CSRF_HEADER);
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

/**
 * Constant-time comparison. Length is leaked first on purpose (it is public in
 * both channels); `crypto.timingSafeEqual` itself throws on unequal lengths.
 */
export function csrfTokensMatch(header: string | null, cookie: string | null): boolean {
  if (!header || !cookie) return false;
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(cookie, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function setCsrfCookie(res: Response, value: string, secure: boolean): void {
  const parts = [
    `${CSRF_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${CSRF_MAX_AGE_SECONDS}`,
    `Expires=${new Date(Date.now() + CSRF_MAX_AGE_SECONDS * 1000).toUTCString()}`,
  ];
  if (secure) parts.push('Secure');
  // Readable by first-party JavaScript (no HttpOnly) so the SPA can echo it
  // back in X-CSRF-Token.
  res.append('Set-Cookie', parts.join('; '));
}

/**
 * Issue (or refresh) the CSRF cookie for an authenticated session. The browser
 * already holding a well-formed token keeps it so concurrent tabs never fight
 * over a rotating value.
 */
export function ensureCsrfCookie(req: Request, res: Response, secure: boolean): string {
  const existing = csrfCookieValue(req);
  const value = looksLikeCsrfToken(existing) ? (existing as string) : newCsrfToken();
  setCsrfCookie(res, value, secure);
  return value;
}
