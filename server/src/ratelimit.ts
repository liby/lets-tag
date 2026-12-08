/** Fixed-window counters in memory; the server runs as a single instance, so a restart only resets the windows. */
export class RateLimiter {
  private windows = new Map<string, { count: number; resetAt: number }>();

  /** Adds `cost` to `key`'s window unless that would pass `limit` per `windowMs`; returns whether it did. */
  take(key: string, limit: number, windowMs: number, cost = 1): boolean {
    const t = Date.now();
    let w = this.windows.get(key);
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + windowMs };
      this.windows.set(key, w);
    }
    if (w.count + cost > limit) return false;
    w.count += cost;
    return true;
  }

  /** Whether `key`'s window has no room for `cost` left; adds nothing. */
  full(key: string, limit: number, cost = 1): boolean {
    const w = this.windows.get(key);
    return !!w && w.resetAt > Date.now() && w.count + cost > limit;
  }

  sweep(): void {
    const t = Date.now();
    for (const [k, w] of this.windows) if (w.resetAt <= t) this.windows.delete(k);
  }
}
