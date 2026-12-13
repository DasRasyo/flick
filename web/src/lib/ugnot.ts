// Exact GNOT <-> ugnot conversion. Money is always a bigint number of ugnot;
// floats never touch amounts.

export const UGNOT_PER_GNOT = 1_000_000n;
export const GNOT_DECIMALS = 6;
// The realm records payment totals in signed 64-bit ugnot.
export const MAX_UGNOT = (1n << 63n) - 1n;

export type ParseError = 'empty' | 'format' | 'decimals' | 'negative' | 'zero' | 'ambiguous' | 'tooLarge';

export type ParseResult = { ok: true; ugnot: bigint } | { ok: false; error: ParseError };

/**
 * Parses a decimal GNOT amount typed by a person ("1", "1.5", ".25", "2,75",
 * "3 GNOT") into ugnot, with the same rules as the server parser
 * (server/src/util/amount.ts). Either "." or "," is the decimal separator.
 * Anything that looks like a thousands separator is refused as ambiguous
 * rather than guessed: "1,000", "1.000", "1 000", "1,000.5", "1.000.000"
 * (a separator followed by exactly three digits after a non-zero whole part,
 * more than one separator, or spaces between digits). "0,500" and "1.5" are fine.
 * Signs, exponents, a trailing separator ("5.") and more than six decimals are rejected.
 */
export function parseGnot(input: string): ParseResult {
  let s = input.trim();
  if (s === '') return { ok: false, error: 'empty' };
  if (s.length > 40) return { ok: false, error: 'format' };
  s = s.replace(/\s*gnot$/i, '').trim();
  if (s === '') return { ok: false, error: 'empty' };
  if (s.startsWith('-')) return { ok: false, error: 'negative' };
  // Digits separated by spaces or by several separators: a grouped number.
  if (/\d\s+\d/.test(s) || /^\d+([.,\s]\d{3})+([.,]\d*)?$/.test(s) && /[.,\s].*[.,\s]/.test(s)) {
    return { ok: false, error: 'ambiguous' };
  }
  const m = /^(\d*)([.,])?(\d*)$/.exec(s);
  if (!m) return { ok: false, error: 'format' };
  const whole = m[1] ?? '';
  const sep = m[2];
  const frac = m[3] ?? '';
  if (whole === '' && frac === '') return { ok: false, error: 'format' };
  if (sep && frac === '') return { ok: false, error: 'format' };
  if (sep && frac.length === 3 && whole !== '' && !/^0+$/.test(whole)) return { ok: false, error: 'ambiguous' };
  if (frac.length > GNOT_DECIMALS) return { ok: false, error: 'decimals' };
  if (whole.length > 15) return { ok: false, error: 'format' };
  const ugnot =
    BigInt(whole === '' ? '0' : whole) * UGNOT_PER_GNOT +
    BigInt((frac + '000000').slice(0, GNOT_DECIMALS));
  if (ugnot > MAX_UGNOT) return { ok: false, error: 'tooLarge' };
  if (ugnot === 0n) return { ok: false, error: 'zero' };
  return { ok: true, ugnot };
}

/**
 * Formats ugnot as a GNOT decimal string with up to 6 decimals, trailing zeros
 * trimmed and optional comma grouping.
 */
export function formatGnot(ugnot: bigint, opts: { group?: boolean; minDecimals?: number } = {}): string {
  const neg = ugnot < 0n;
  const abs = neg ? -ugnot : ugnot;
  const whole = abs / UGNOT_PER_GNOT;
  let frac = (abs % UGNOT_PER_GNOT).toString().padStart(GNOT_DECIMALS, '0').replace(/0+$/, '');
  const min = opts.minDecimals ?? 0;
  if (frac.length < min) frac = frac.padEnd(min, '0');
  let w = whole.toString();
  if (opts.group) w = w.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + w + (frac ? '.' + frac : '');
}

/**
 * Formats ugnot for an editable amount field (no grouping) so that `parseGnot` reads it back exactly: an amount with exactly
 * three decimals gets a fourth zero ("1.1250") so it is never mistaken for a
 * thousands group.
 */
export function formatGnotInput(ugnot: bigint): string {
  let s = formatGnot(ugnot);
  const m = /^(\d+)[.,](\d{3})$/.exec(s);
  if (m && !/^0+$/.test(m[1] ?? '')) s += '0';
  return s;
}

/** Parses a non-negative integer ugnot value from a string, number or bigint. */
export function toUgnot(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('not an integer amount');
    return BigInt(v);
  }
  if (typeof v === 'string') {
    const s = v.trim().replace(/ugnot$/, '');
    if (!/^-?\d+$/.test(s)) throw new Error('not an integer amount');
    return BigInt(s);
  }
  throw new Error('not an amount');
}

/** Reads the ugnot balance out of a coins string such as "3618115104ugnot,5foo". */
export function ugnotFromCoins(coins: string | undefined | null): bigint {
  if (!coins) return 0n;
  for (const part of coins.split(',')) {
    const m = /^\s*(\d+)ugnot\s*$/.exec(part);
    if (m && m[1]) return BigInt(m[1]);
  }
  return 0n;
}

/** The `send` field of a MsgCall: "<n>ugnot", or "" for zero. */
export function coinsString(ugnot: bigint): string {
  if (ugnot < 0n) throw new Error('negative amount');
  return ugnot === 0n ? '' : `${ugnot}ugnot`;
}

/** Two exact readings of a single ambiguous decimal or grouping separator.
 * The caller still has to validate the selected amount against the current limits.
 */
export function amountChoices(input: string): [bigint, bigint] | null {
  const text = input.trim();
  if (text.length > 40) return null;
  const m = /^(\d{1,12})[.,](\d{3})(?:\s*gnot)?$/i.exec(text);
  if (!m || !m[1] || !m[2] || BigInt(m[1]) === 0n) return null;
  const digits = BigInt(m[1] + m[2]);
  return [digits * (UGNOT_PER_GNOT / 1000n), digits * UGNOT_PER_GNOT];
}
