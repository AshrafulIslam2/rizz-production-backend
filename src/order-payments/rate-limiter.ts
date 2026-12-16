/**
 * A small fixed-window rate limiter, in memory.
 *
 * Enough for one backend process behind nginx. It is a second line of defence
 * for the public tracking routes — the first is that tracking codes are random
 * and phone lookups only ever return masked data.
 */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Count one hit; false when the key is over its limit for this window. */
  hit(key: string, limit: number, windowMs: number): boolean {
    const t = this.now();
    if (this.hits.size > 10_000) this.sweep(t);

    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= t) {
      this.hits.set(key, { count: 1, resetAt: t + windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  }

  /** Seconds until the key may try again (0 when it may now). */
  retryAfter(key: string): number {
    const e = this.hits.get(key);
    return e ? Math.max(0, Math.ceil((e.resetAt - this.now()) / 1000)) : 0;
  }

  private sweep(t: number) {
    for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
  }
}

type ReqLike = {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
};

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? '';

/**
 * The caller's address.
 *
 * nginx appends the real client to X-Forwarded-For, so the LAST entry is the
 * one a client cannot forge. Falls back to X-Real-IP, then the socket.
 */
export function clientIp(req: ReqLike): string {
  const xff = first(req?.headers?.['x-forwarded-for'])
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (xff.length) return xff[xff.length - 1];
  const real = first(req?.headers?.['x-real-ip']).trim();
  if (real) return real;
  return req?.ip || req?.socket?.remoteAddress || 'unknown';
}

/** Loopback means "no proxy told us who this is" — never limit everyone as one. */
export function isLoopback(ip: string): boolean {
  return ip === 'unknown' || ip === '::1' || ip.startsWith('127.') || ip === '::ffff:127.0.0.1';
}
