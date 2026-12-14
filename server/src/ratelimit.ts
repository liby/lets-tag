/** Fixed-window counters in memory; the server runs as a single instance, so a restart only resets the windows. */
export class RateLimiter {
  private windows = new Map<string, { count: number; resetAt: number }>();

  /** Zero on success, otherwise the seconds until the caller can retry. */
  take(key: string, limit: number, windowMs: number, cost = 1): number {
    const t = Date.now();
    let w = this.windows.get(key);
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + windowMs };
      this.windows.set(key, w);
      setTimeout(() => {
        if (this.windows.get(key) === w) this.windows.delete(key);
      }, windowMs).unref();
    }
    if (w.count + cost > limit) return Math.ceil((w.resetAt - t) / 1000);
    w.count += cost;
    return 0;
  }

  retryAfter(key: string, limit: number): number {
    const w = this.windows.get(key);
    return w && w.count >= limit ? Math.max(0, Math.ceil((w.resetAt - Date.now()) / 1000)) : 0;
  }
}
