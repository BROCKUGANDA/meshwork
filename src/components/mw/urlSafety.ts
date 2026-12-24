/**
 * External-URL safety: only http(s) URLs may be handed to href / location.assign.
 * A compromised or misconfigured Paystack response must never reach
 * javascript: or data: through the client.
 */
export const isSafeExternalUrl = (url: string): boolean => /^https?:\/\//i.test((url || '').trim());

export const safeExternalUrl = (url: string): string => (isSafeExternalUrl(url) ? url : '#');
