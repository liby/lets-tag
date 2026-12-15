type Bucket = { key: string; n: number; ms: number };

/** Fixed-window counters in memory; the server runs as a single instance, so a restart only resets the windows. */
export class RateLimiter {
  private windows = new Map<string, { count: number; resetAt: number }>();

  /** Zero on success, otherwise the seconds until the caller can retry. */
  take(key: string, limit: number, windowMs: number, cost = 1): number {
    return this.takeAll([{ key, n: limit, ms: windowMs }], cost);
  }

  takeAll(buckets: Bucket[], cost = 1): number {
    const now = Date.now();
    let wait = 0;
    for (const { key, n, ms } of buckets) {
      const w = this.windows.get(key);
      if (w && w.resetAt > now) {
        if (w.count + cost > n) wait = Math.max(wait, w.resetAt - now);
      } else if (cost > n) wait = Math.max(wait, ms);
    }
    if (wait) return Math.ceil(wait / 1000);

    for (const { key, ms } of buckets) {
      const current = this.windows.get(key);
      if (current && current.resetAt > now) {
        current.count += cost;
        continue;
      }
      const w = { count: cost, resetAt: now + ms };
      this.windows.set(key, w);
      setTimeout(() => {
        if (this.windows.get(key) === w) this.windows.delete(key);
      }, ms).unref();
    }
    return 0;
  }

  retryAfter(key: string, limit: number): number {
    const w = this.windows.get(key);
    return w && w.count >= limit ? Math.max(0, Math.ceil((w.resetAt - Date.now()) / 1000)) : 0;
  }
}
