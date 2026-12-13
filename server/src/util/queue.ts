// One global, prioritized, bounded queue for gnokey work.
//
// gnokey opens the keybase (leveldb) with an exclusive lock, so invocations
// must never overlap, and a simulate→broadcast pair should run as one unit.
// Lower priority numbers run first (FIFO within a priority). Work that may
// be refused when the queue is full gets a BusyError instead of piling up.

export class BusyError extends Error {
  constructor() {
    super("transaction queue is full");
  }
}

export const PRIORITY = {
  /** Bind / attester work and keybase lookups. */
  high: 0,
  /**
   * The broadcast half of user-facing relayer work whose simulation already
   * ran: it goes ahead of new simulations, so under a slow chain a claim that
   * passed simulation is sent instead of waiting behind every later claim's
   * simulation until its deadline.
   */
  send: 0.5,
  /** User-facing relayer work (link claims, Claim buttons). */
  normal: 1,
  /** Keeper passes and background deliveries. */
  background: 2,
} as const;
export type Priority = (typeof PRIORITY)[keyof typeof PRIORITY];

interface Waiter {
  prio: number;
  seq: number;
  start: () => void;
}

export class PriorityQueue {
  private busy = false;
  private waiting: Waiter[] = [];
  private seq = 0;

  /** maxWaiting: at or above this many queued jobs, capped work is refused. */
  constructor(readonly maxWaiting = 20) {}

  get waitingCount(): number {
    return this.waiting.length;
  }

  /**
   * Runs fn when it is its turn. `capped` work is refused with BusyError when
   * `max` (default maxWaiting) jobs are already queued. Once `signal` is
   * aborted, a job that has not started is taken out of the queue (it no
   * longer counts against the cap) and rejected with `abortError()`.
   */
  run<T>(
    prio: number,
    fn: () => Promise<T>,
    opts: { capped?: boolean; max?: number; signal?: AbortSignal; abortError?: () => Error } = {},
  ): Promise<T> {
    const abortError = opts.abortError ?? (() => new Error("aborted before its turn"));
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(abortError());
    if (opts.capped && this.busy && this.waiting.length >= (opts.max ?? this.maxWaiting)) {
      return Promise.reject(new BusyError());
    }
    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const start = () => {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        this.busy = true;
        let p: Promise<T>;
        try {
          p = fn();
        } catch (e) {
          p = Promise.reject(e);
        }
        p.then(resolve, reject).finally(() => {
          this.busy = false;
          this.next();
        });
      };
      if (!this.busy) {
        start();
        return;
      }
      const w: Waiter = { prio, seq: this.seq++, start };
      let i = this.waiting.length;
      while (i > 0 && this.waiting[i - 1]!.prio > prio) i--;
      this.waiting.splice(i, 0, w);
      if (signal) {
        onAbort = () => {
          const at = this.waiting.indexOf(w);
          if (at < 0) return; // already started
          this.waiting.splice(at, 1);
          reject(abortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  private next(): void {
    const w = this.waiting.shift();
    if (w) w.start();
  }
}
