const textEncoder = new TextEncoder();

export function byteLength(s: string): number {
  return textEncoder.encode(s).length;
}

export type MemoProblem = 'long' | 'control' | 'invisible' | 'encoding' | null;

/**
 * Mirrors the realm's memo rules: ≤ max bytes, no C0/C1 control characters,
 * no invisible or bidirectional formatting characters (they can disguise text).
 * U+200D (zero-width joiner) is allowed: emoji such as 👩‍💻 or 🏳️‍🌈 need it.
 */
export function memoProblem(s: string, max = 140): MemoProblem {
  // TextEncoder silently replaces a lone surrogate. Refuse the incomplete
  // character before measuring bytes or sending a different note.
  if (/[\ud800-\udfff]/u.test(s)) return 'encoding';
  if (byteLength(s) > max) return 'long';
  if (/[\u0000-\u001f\u007f-\u009f]/.test(s)) return 'control';
  if (/[\u200b\u200c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(s)) return 'invisible';
  return null;
}

/** True if the memo is acceptable to the realm. */
export function memoOk(s: string, max = 140): boolean {
  return memoProblem(s, max) === null;
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Uniformly random [A-Za-z0-9] string (rejection sampling, no modulo bias). */
export function randomRef(len = 12): string {
  let out = '';
  const buf = new Uint8Array(len * 2);
  while (out.length < len) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < 248 && out.length < len) out += ALNUM[b % 62];
    }
  }
  return out;
}

export function isRef(s: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(s);
}

export function isIntentId(s: string): boolean {
  return /^[0-9a-f]{32}$/.test(s);
}

export function isHandle(s: string): boolean {
  return /^(discord|telegram|x):[1-9]\d{0,31}$/.test(s);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Like sleep, but resolves at once when `signal` is aborted (its timer and listener are cleaned up). */
export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((r) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      r();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Asks `isGone` every `everyMs` until it says true ("gone"), `windowMs` has
 * passed ("waiting" only after a successful final check) or `signal` is aborted ("aborted", at once: the wait
 * between checks ends with the abort). A failed check (null or a throw)
 * returns "unknown" if it is the final check.
 */
export async function watchUntilGone(
  isGone: () => Promise<boolean | null>,
  opts: { windowMs: number; everyMs: number; signal?: AbortSignal; now?: () => number; wait?: (ms: number) => Promise<void> },
): Promise<'gone' | 'waiting' | 'unknown' | 'aborted'> {
  const now = opts.now ?? Date.now;
  const wait = opts.wait ?? ((ms: number) => sleepUnlessAborted(ms, opts.signal));
  const end = now() + opts.windowMs;
  if (opts.signal?.aborted) return 'aborted';
  let gone: boolean | null = null;
  while (now() < end) {
    await wait(Math.min(opts.everyMs, Math.max(0, end - now())));
    if (opts.signal?.aborted) return 'aborted';
    try {
      gone = await isGone();
    } catch {
      gone = null;
    }
    if (opts.signal?.aborted) return 'aborted';
    if (gone === true) return 'gone';
  }
  return gone === false ? 'waiting' : 'unknown';
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Crude phone/tablet detection, used only to choose which help to show first. */
export function isMobile(): boolean {
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  if (nav.userAgentData?.mobile !== undefined) return nav.userAgentData.mobile;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

/** Keep the deadline active while reading the body, including after HTTP headers arrive. */
export async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<{ res: Response; json: unknown }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    try {
      return { res, json: await res.json() };
    } catch (e) {
      // A gateway can return plain text instead of a JSON error body.
      if (ctl.signal.aborted) throw e;
      return { res, json: undefined };
    }
  } finally {
    clearTimeout(timer);
  }
}
