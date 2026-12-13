// In-memory fixed-window limiter for bot actions (HTTP routes use
// @fastify/rate-limit). Bounded: old windows are swept.

export class RateLimiter {
  private hits = new Map<string, { start: number; n: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Returns true if the action is allowed (and counts it). */
  take(key: string): boolean {
    const t = this.now();
    if (this.hits.size > 10_000) this.sweep(t);
    const h = this.hits.get(key);
    if (!h || t - h.start >= this.windowMs) {
      this.hits.set(key, { start: t, n: 1 });
      return true;
    }
    if (h.n >= this.max) return false;
    h.n++;
    return true;
  }

  private sweep(t: number): void {
    for (const [k, h] of this.hits) if (t - h.start >= this.windowMs) this.hits.delete(k);
  }
}
