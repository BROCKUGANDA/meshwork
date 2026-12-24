/**
 * MESHWORK Redis coordination layer (rate limiting + multi-instance SSE fan-out).
 * Falls back to in-process memory when REDIS_URL is not configured or unreachable.
 */

import Redis from 'ioredis';

const CHANNEL = 'meshwork:events';
let redis: Redis | null = null;
let subscriber: Redis | null = null;
let connected = false;
let configured = false;
const memoryWindows = new Map<string, { count: number; resetAt: number }>();
let lastPrune = Date.now();
const remoteHandlers: Array<(payload: string) => void> = [];

export async function initCache(): Promise<void> {
  const url = (process.env.REDIS_URL || '').trim();
  configured = Boolean(url);
  if (!url) return;
  try {
    const opts = {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 3000,
      retryStrategy: (times: number) => (times > 3 ? null : Math.min(times * 200, 1000)),
      keyPrefix: 'meshwork:',
    } as const;
    redis = new Redis(url, opts);
    redis.on('error', () => {
      /* handled via fallback below */
    });
    await redis.connect();
    await redis.ping();
    subscriber = new Redis(url, opts);
    subscriber.on('error', () => undefined);
    await subscriber.connect();
    await subscriber.subscribe(CHANNEL);
    subscriber.on('message', (_channel, message) => {
      for (const handler of remoteHandlers) {
        try {
          handler(message);
        } catch {
          /* ignore handler errors */
        }
      }
    });
    connected = true;
  } catch (err) {
    console.warn('[cache] Redis unavailable, using in-process fallback:', err instanceof Error ? err.message : err);
    redis?.disconnect();
    subscriber?.disconnect();
    redis = null;
    subscriber = null;
    connected = false;
  }
}

export function getCacheStatus() {
  return {
    configured,
    connected,
    provider: connected ? 'redis' : 'memory',
  };
}

const INCR_FIRST_SEEN_EXPIRE = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`;

export async function rateLimitCheck(
  key: string,
  limit: number,
  windowSeconds: number
): Promise<{ allowed: boolean; remaining: number; resetAt: number }> {
  const now = Date.now();
  if (connected && redis) {
    try {
      const redisKey = `ratelimit:${key}`;
      // INCR and the first-seen EXPIRE run as one atomic script: a failover
      // between them can no longer strand a counter without a TTL (429-forever).
      const count = Number(await redis.eval(INCR_FIRST_SEEN_EXPIRE, 1, redisKey, String(windowSeconds)));
      const ttl = Number(await redis.ttl(redisKey));
      return {
        allowed: count <= limit,
        remaining: Math.max(0, limit - count),
        resetAt: now + (ttl > 0 ? ttl : windowSeconds) * 1000,
      };
    } catch {
      // Limiter backend failure fails CLOSED: unthrottled traffic must never be
      // the fallback state, so surface the error to the middleware (503) instead
      // of silently counting in this process only.
      throw new Error('Rate limiter backend unavailable.');
    }
  }
  if (now - lastPrune > 5 * 60_000) {
    for (const [k, v] of memoryWindows) {
      if (now > v.resetAt) memoryWindows.delete(k);
    }
    lastPrune = now;
  }
  const bucket = memoryWindows.get(key);
  if (!bucket || now > bucket.resetAt) {
    memoryWindows.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
    if (memoryWindows.size > 5000) {
      // Evict expired buckets only; an active bucket mid-window is never dropped
      // (dropping it would reset that client's allowance on demand).
      for (const [k, v] of [...memoryWindows.entries()]) {
        if (now > v.resetAt) memoryWindows.delete(k);
      }
    }
    return { allowed: true, remaining: limit - 1, resetAt: now + windowSeconds * 1000 };
  }
  bucket.count += 1;
  return { allowed: bucket.count <= limit, remaining: Math.max(0, limit - bucket.count), resetAt: bucket.resetAt };
}

export function onRemoteEvent(handler: (payload: string) => void): void {
  remoteHandlers.push(handler);
}

export async function publishEvent(payload: string): Promise<boolean> {
  if (!connected || !redis) return false;
  try {
    await redis.publish(CHANNEL, payload);
    return true;
  } catch {
    return false;
  }
}

export async function closeCache(): Promise<void> {
  if (subscriber) {
    await subscriber.quit().catch(() => undefined);
    subscriber = null;
  }
  if (redis) {
    await redis.quit().catch(() => undefined);
    redis = null;
  }
  connected = false;
}
