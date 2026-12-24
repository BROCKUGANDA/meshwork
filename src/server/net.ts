/**
 * Safe outbound HTTP target validation (SSRF guard) for developer webhooks,
 * A2A agents and evaluator endpoints. Blocks loopback/private/link-local
 * addresses after DNS resolution. Private targets can be enabled for local
 * integration tests via ALLOW_PRIVATE_OUTBOUND_TARGETS=true.
 */

import dns from 'node:dns/promises';
import nodeDns from 'node:dns';
import net from 'node:net';

function isPrivateIPv4(ip: string): boolean {
  const quad = ip.split('.');
  if (quad.length !== 4) return true;
  const parts: number[] = [];
  for (const q of quad) {
    if (!/^\d{1,3}$/.test(q)) return true;
    const n = Number(q);
    if (n > 255) return true;
    parts.push(n);
  }
  const [a, b, c] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 special-purpose
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a >= 224) return true; // multicast/reserved
  return false;
}

// ---- IPv6 parsing (canonical 16-bit groups) ----

function groupsFromHex(pieces: string[], allowV4Tail: boolean): number[] | null {
  const groups: number[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (piece.includes('.')) {
      if (!allowV4Tail || i !== pieces.length - 1) return null;
      const quad = piece.split('.');
      if (quad.length !== 4) return null;
      const bytes: number[] = [];
      for (const q of quad) {
        if (!/^\d{1,3}$/.test(q)) return null;
        const n = Number(q);
        if (n > 255) return null;
        bytes.push(n);
      }
      groups.push((bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3]);
      return groups;
    }
    if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
    groups.push(parseInt(piece, 16));
  }
  return groups;
}

/** Expand an IPv6 literal to its eight 16-bit groups, or null when malformed. */
function parseIPv6Groups(ip: string): number[] | null {
  const lower = ip.toLowerCase().trim();
  const sep = lower.split('::');
  if (sep.length > 2) return null;
  let leftPieces: string[];
  let rightPieces: string[];
  if (sep.length === 2) {
    leftPieces = sep[0] === '' ? [] : sep[0].split(':');
    rightPieces = sep[1] === '' ? [] : sep[1].split(':');
  } else {
    leftPieces = lower.split(':');
    rightPieces = [];
  }
  const left = groupsFromHex(leftPieces, false);
  if (!left) return null;
  const right = groupsFromHex(rightPieces, true);
  if (!right) return null;
  if (sep.length === 2) {
    if (left.length + right.length > 7) return null;
    const fill = 8 - left.length - right.length;
    return [...left, ...new Array<number>(fill).fill(0), ...right];
  }
  if (left.length !== 8) return null;
  return left;
}

function ipv4From32(n: number): string {
  const unsigned = n >>> 0;
  return [24, 16, 8, 0].map((shift) => (unsigned >>> shift) & 0xff).join('.');
}

function isPrivateIPv6(ip: string): boolean {
  const groups = parseIPv6Groups(ip);
  if (!groups) return true; // malformed IPv6 literals fail closed
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) return true; // unspecified
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true; // loopback ::1 (any full form)
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true; // link local fe80::/10 (fe80..febf)
  if ((g0 & 0xffc0) === 0xfec0) return true; // site-local fec0::/10 (deprecated)
  if ((g0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
  // IPv4-mapped ::ffff:0:0/96 (dotted, hex or full form)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIPv4(ipv4From32((g6 << 16) | g7));
  }
  // IPv4-compatible ::/96 (deprecated) embeds an IPv4 in the last 32 bits
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && !(g6 === 0 && g7 === 0) && !(g6 === 0 && g7 === 1)) {
    return isPrivateIPv4(ipv4From32((g6 << 16) | g7));
  }
  // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/96 embed an IPv4
  if (g0 === 0x0064 && g1 === 0xff9b && g3 === 0 && g4 === 0 && g5 === 0 && (g2 === 0 || g2 === 1)) {
    return isPrivateIPv4(ipv4From32((g6 << 16) | g7));
  }
  // 6to4 2002::/16 embeds an IPv4 in groups 1-2
  if (g0 === 0x2002) {
    return isPrivateIPv4(ipv4From32(((g1 << 16) | g2) >>> 0));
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
 * Hostname safety check for URL guards: resolves every A/AAAA record and
 * applies isPrivateAddress. Unresolvable hostnames fail closed. Returns true
 * when the host must be blocked.
 */
export async function isUnsafeOutboundHost(host: string): Promise<boolean> {
  const lower = String(host || '').toLowerCase().trim();
  if (!lower) return true;
  if (net.isIP(lower) !== 0) return isPrivateAddress(lower);
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.local') ||
    lower.endsWith('.lan') ||
    lower.endsWith('.corp')
  ) {
    return true;
  }
  const addresses: string[] = [];
  for (const resolver of [dns.resolve4, dns.resolve6]) {
    try {
      addresses.push(...(await resolver(lower)));
    } catch {
      /* record family absent for this host */
    }
  }
  try {
    const viaGetaddrinfo = await dns.lookup(lower, { all: true });
    addresses.push(...viaGetaddrinfo.map((entry) => entry.address));
  } catch {
    /* hosts-file resolution is best-effort; DNS records above decide */
  }
  if (addresses.length === 0) return true;
  return addresses.some((address) => isPrivateAddress(address));
}


// ---------- DNS-rebinding pin ----------
// Hostnames cleared by assertSafeOutboundUrl are re-resolved and re-validated
// at connect time: any outbound socket for those hostnames goes through the
// patched lookup below, so a rebinding attacker who answers public to the
// guard cannot answer private to the fetch.

const guardedHosts = new Map<string, true>();

function guardHost(host: string): void {
  const key = host.toLowerCase();
  if (guardedHosts.has(key)) return;
  if (guardedHosts.size >= 4096) {
    const oldest = guardedHosts.keys().next().value;
    if (oldest !== undefined) guardedHosts.delete(oldest);
  }
  guardedHosts.set(key, true);
}

const originalLookup = nodeDns.lookup.bind(nodeDns);

function lookupAllViaOriginal(host: string): Promise<Array<{ address: string; family: number }>> {
  return new Promise((resolve, reject) => {
    originalLookup(host, { all: true }, (err: Error | null, addresses?: Array<{ address: string; family: number }>) => {
      if (err) reject(err);
      else resolve(addresses || []);
    });
  });
}

function revalidateGuardedHost(host: string, options: unknown, originalCallback: (...args: unknown[]) => void): void {
  const wrapped = (...result: unknown[]): void => {
    const err = result[0] as Error | null;
    if (err) {
      originalCallback(err);
      return;
    }
    const addresses: Array<{ address: string; family: number }> = (options as { all?: boolean } | undefined)?.all
      ? (result[1] as Array<{ address: string; family: number }>)
      : [{ address: result[1] as string, family: result[2] as number }];
    for (const entry of addresses) {
      if (isPrivateAddress(entry.address)) {
        originalCallback(new Error('Target host resolves to a private or loopback address and is blocked.'));
        return;
      }
    }
    originalCallback(...result);
  };
  originalLookup(host, options as never, wrapped as never);
}

(nodeDns as unknown as Record<string, unknown>).lookup = function patchedLookup(
  this: unknown,
  ...args: unknown[]
): unknown {
  const hostname = typeof args[0] === 'string' ? args[0].toLowerCase() : '';
  if (!hostname || !guardedHosts.has(hostname)) {
    return originalLookup.apply(nodeDns, args as never);
  }
  const callback = args.find((a) => typeof a === 'function');
  if (typeof callback !== 'function') {
    return originalLookup.apply(nodeDns, args as never);
  }
  const options = args.find((a) => typeof a === 'object' && a !== null) as { all?: boolean } | undefined;
  revalidateGuardedHost(args[0] as string, options, callback as (...a: unknown[]) => void);
  return undefined;
};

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
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.corp')
  ) {
    if (!allowPrivate) throw new Error('Private or loopback target hostnames are blocked.');
    return url;
  }
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`Target host "${host}" could not be resolved.`);
  }
  // Enumerate every A/AAAA record at DNS level too: getaddrinfo ordering can
  // hide records (for example IPv6 AAAA) the fetch would still connect to.
  const dnsRecords: string[] = [];
  for (const resolver of [dns.resolve4, dns.resolve6]) {
    try {
      dnsRecords.push(...(await resolver(host)));
    } catch {
      /* record family absent for this host */
    }
  }
  const candidates = [
    ...addresses.map((entry) => entry.address),
    ...dnsRecords,
  ];
  if (candidates.length === 0) throw new Error(`Target host "${host}" did not resolve to any address.`);
  if (!allowPrivate) {
    for (const address of candidates) {
      if (isPrivateAddress(address)) {
        throw new Error('Target host resolves to a private or loopback address and is blocked.');
      }
    }
  }
  // Pin the hostname for connect-time re-validation (DNS rebinding guard).
  // Test mode (allowPrivate) stays unpinned so private mock targets keep working.
  if (!allowPrivate) guardHost(host);
  return url;
}
