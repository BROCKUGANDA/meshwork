/**
 * Safe outbound HTTP target validation (SSRF guard) for developer webhooks,
 * A2A agents and evaluator endpoints. Blocks loopback/private/link-local
 * addresses after DNS resolution. Private targets can be enabled for local
 * integration tests via ALLOW_PRIVATE_OUTBOUND_TARGETS=true.
 */

import dns from 'node:dns/promises';
import net from 'node:net';

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a >= 224) return true; // multicast/reserved
  return false;
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique local
  if (lower.startsWith('fe80')) return true; // link local
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice(7);
    if (net.isIPv4(mapped)) return isPrivateIPv4(mapped);
  }
  return false;
}

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  if (net.isIPv6(ip)) return isPrivateIPv6(ip);
  return true;
}

export function allowPrivateOutbound(): boolean {
  return (process.env.ALLOW_PRIVATE_OUTBOUND_TARGETS || '').toLowerCase() === 'true';
}

/**
 * Validate a URL for outbound HTTP(S) calls. Returns the parsed URL or throws.
 * When `allowPrivateOverride` is true (test mode), private targets are allowed
 * only if ALLOW_PRIVATE_OUTBOUND_TARGETS=true too.
 */
export async function assertSafeOutboundUrl(raw: string, options?: { allowPrivateOverride?: boolean }): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Target URL is not a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Only HTTP(S) targets are allowed.');
  }
  if (url.username || url.password) throw new Error('Credentials embedded in URLs are not allowed.');
  const host = url.hostname.toLowerCase();
  const allowPrivate = allowPrivateOutbound() && (options?.allowPrivateOverride ?? true);
  const hostIsIp = net.isIP(host) !== 0;
  if (hostIsIp) {
    if (!allowPrivate && isPrivateAddress(host)) throw new Error('Private or loopback target addresses are blocked.');
    return url;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    if (!allowPrivate) throw new Error('Private or loopback target hostnames are blocked.');
    return url;
  }
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`Target host "${host}" could not be resolved.`);
  }
  if (addresses.length === 0) throw new Error(`Target host "${host}" did not resolve to any address.`);
  if (!allowPrivate) {
    for (const entry of addresses) {
      if (isPrivateAddress(entry.address)) {
        throw new Error('Target host resolves to a private or loopback address and is blocked.');
      }
    }
  }
  return url;
}
