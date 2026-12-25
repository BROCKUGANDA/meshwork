import { friendlyByCode, friendlyText, GENERIC_FALLBACK } from './friendlyError';

export class ApiError extends Error {
  code?: string;
  status: number;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Friendly sentence for an HTTP status when the body carried no code at all. */
function statusSentence(status: number): string | null {
  if (status === 401) return 'Please sign in to continue.';
  if (status === 403) return 'Your account does not allow this action.';
  if (status === 404) return friendlyByCode('NOT_FOUND');
  if (status === 429) return 'Too many requests - please wait and try again.';
  if (status >= 500) return 'MESHWORK is unavailable - please try again.';
  return null;
}

/**
 * Readable double-submit CSRF cookie (set by the control plane on session
 * authentication); echoed back in X-CSRF-Token on mutating calls.
 */
export function readCsrfCookie(): string | null {
  try {
    const raw = document.cookie || '';
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      if (part.slice(0, idx).trim() !== 'csrf_token') continue;
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  } catch {
    /* cookie unreadable: the request simply goes out without the header */
  }
  return null;
}

/**
 * Shared fetch wrapper: every api()/fetch call site goes through here so a
 * failure always surfaces as one friendly sentence, never a raw code.
 * Mutating calls echo the csrf_token cookie in X-CSRF-Token (double-submit).
 */
export async function apiFetch(path: string, options?: RequestInit): Promise<Response> {
  const method = String(options?.method || 'GET').toUpperCase();
  const optHeaders = options?.headers;
  if (optHeaders instanceof Headers) {
    const merged = new Headers(optHeaders);
    if (method !== 'GET' && method !== 'HEAD' && !merged.has('x-csrf-token')) {
      const csrf = readCsrfCookie();
      if (csrf) merged.set('x-csrf-token', csrf);
    }
    return fetch(path, { ...options, headers: merged });
  }
  const plain = (optHeaders || {}) as Record<string, string>;
  const hasCsrf = Object.keys(plain).some((k) => k.toLowerCase() === 'x-csrf-token');
  const finalHeaders: Record<string, string> = {};
  if (method !== 'GET' && method !== 'HEAD' && !hasCsrf) {
    const csrf = readCsrfCookie();
    if (csrf) finalHeaders['X-CSRF-Token'] = csrf;
  }
  if (plain && Object.keys(plain).length > 0) {
    Object.assign(finalHeaders, plain);
  } else if (!plain || Object.keys(plain).length === 0) {
    // Preserve the historical default for header-less calls.
    if (!(options && options.headers)) finalHeaders['Content-Type'] = 'application/json';
  }
  return fetch(path, { ...options, headers: finalHeaders });
}

/** Parse a response body safely; unparsable payloads read as null. */
async function bodyData(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** One friendly message for a failed response; codes stay server-side only. */
export function friendlyResponseError(res: Response, data: any): string {
  const code = data && typeof data.code === 'string' ? data.code : undefined;
  const mapped = code ? friendlyByCode(code) : null;
  if (mapped) return mapped;
  const safeError = data && typeof data.error === 'string' ? friendlyText(data.error, GENERIC_FALLBACK) : null;
  if (safeError) return safeError;
  return statusSentence(res.status) || `Request failed - please try again.`;
}

export async function apiRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await apiFetch(path, options);

  const data = await bodyData(res);

  if (!res.ok) {
    throw new ApiError(friendlyResponseError(res, data), res.status, data?.code);
  }
  return data as T;
}
