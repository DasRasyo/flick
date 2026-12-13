// GNOT amount parsing and formatting. All math is done on integer ugnot
// (1 GNOT = 1,000,000 ugnot) with strings/BigInt, never floats.

export const UGNOT_PER_GNOT = 1_000_000n;
const DECIMALS = 6;
// The realm records payment totals in signed 64-bit ugnot.
const MAX_UGNOT = (1n << 63n) - 1n;

export type AmountErrorCode =
  | "missing"
  | "too_long"
  | "not_amount"
  | "incomplete"
  | "ambiguous"
  | "decimals"
  | "zero"
  | "min"
  | "max";

/**
 * `error` is an English sentence for logs/tests; bots render `code` (and
 * `limit` for min/max) in English and never echo the input.
 */
export type AmountResult =
  | { ok: true; ugnot: bigint }
  | { ok: false; error: string; code: AmountErrorCode; limit?: bigint };

const fail = (code: AmountErrorCode, error: string, limit?: bigint): AmountResult =>
  limit === undefined ? { ok: false, code, error } : { ok: false, code, error, limit };

export interface AmountLimits {
  minAmount: number | bigint; // ugnot
  maxAmount: number | bigint; // ugnot
}

/**
 * Chat commands split "amount note" at the first space, so "/flick 1 000
 * thanks" would read as 1 GNOT with the note "000 thanks". When a whole
 * number is followed by a note starting with exactly three digits, those
 * digits are put back into the amount ("1 000"), which parseAmount then
 * refuses as ambiguous. A "GNOT" suffix ends the amount, so "1 GNOT 000…"
 * is not touched.
 */
export function rejoinGroupedAmount(amount: string, note: string): { amount: string; note: string } {
  const m = /^(\d{3})(?!\d)([\s\S]*)$/.exec(note);
  if (!/^\d+$/.test(amount) || !m) return { amount, note };
  return { amount: `${amount} ${m[1]}`, note: m[2]!.trim() };
}

/**
 * Parses what a person types as an amount of GNOT:
 *   "5", "5.5", "5,5", "0.25 GNOT", "5gnot", ".5", "0,500", "1.1250"
 * Refused (exactly like web/src/lib/ugnot.ts parseGnot):
 *   - thousands-separator lookalikes: "1,000", "1.000", "1 000", "1,000.5",
 *     "1.000.000", "1.234,5" (a separator followed by exactly three digits
 *     after a non-zero whole part, several separators, spaces between digits)
 *   - more than 6 decimals, signs, exponents, other units, empty input
 * Then enforces the realm's min/max if limits are given.
 */
export function parseAmount(input: string, limits?: AmountLimits): AmountResult {
  if (typeof input !== "string") return fail("missing", "Amount is missing.");
  let s = input.trim();
  if (s === "") return fail("missing", "Amount is missing.");
  if (s.length > 40) return fail("too_long", "That amount is too long.");
  s = s.replace(/\s*gnot$/i, "").trim();
  if (s === "") return fail("missing", "Amount is missing.");

  // Digits separated by spaces, or several separators in a grouping shape
  // ("1 000", "1.000.000", "1.234,5"): a grouped number, refuse rather than guess.
  if (/\d\s+\d/.test(s) || (/^\d+([.,\s]\d{3})+([.,]\d*)?$/.test(s) && /[.,\s].*[.,\s]/.test(s))) {
    return fail("ambiguous", `"${shorten(input)}" is ambiguous. Write 1000 for one thousand, or 1.5 for one and a half.`);
  }
  const m = /^(\d*)([.,])?(\d*)$/.exec(s);
  if (!m) {
    return fail("not_amount", `"${shorten(input)}" is not an amount. Write it like 5, 0.5 or 2.25 GNOT.`);
  }
  const intPart = m[1] ?? "";
  const sep = m[2];
  const fracPart = m[3] ?? "";
  if (intPart === "" && fracPart === "") {
    return fail("not_amount", `"${shorten(input)}" is not an amount.`);
  }
  if (sep && fracPart === "") {
    return fail("incomplete", `"${shorten(input)}" is not a complete amount.`);
  }
  // "1,000" or "1.000" could mean one thousand or one: refuse rather than guess
  // (same rules as the web parser, web/src/lib/ugnot.ts).
  if (sep && fracPart.length === 3 && intPart !== "" && !/^0+$/.test(intPart)) {
    return fail("ambiguous", `"${shorten(input)}" is ambiguous. Write 1000 for one thousand, or 1.5 for one and a half.`);
  }
  if (fracPart.length > DECIMALS) {
    return fail("decimals", "GNOT has at most 6 decimals.");
  }
  if (intPart.length > 15) return fail("too_long", "That amount is too long.");
  const ugnot =
    BigInt(intPart === "" ? "0" : intPart) * UGNOT_PER_GNOT + BigInt(fracPart.padEnd(DECIMALS, "0") || "0");
  if (ugnot <= 0n) return fail("zero", "Amount must be more than 0.");

  if (limits) {
    const min = BigInt(limits.minAmount);
    const max = BigInt(limits.maxAmount);
    if (ugnot < min) return fail("min", `The minimum is ${formatGnot(min)} GNOT.`, min);
    if (ugnot > max) return fail("max", `The maximum is ${formatGnot(max)} GNOT.`, max);
  }
  if (ugnot > MAX_UGNOT) return fail("max", "That amount exceeds the network limit.", MAX_UGNOT);
  return { ok: true, ugnot };
}

/** 5500000n → "5.5"; 250000n → "0.25"; 5000000n → "5". */
export function formatGnot(ugnot: number | bigint | string): string {
  let v = BigInt(ugnot);
  const neg = v < 0n;
  if (neg) v = -v;
  const whole = v / UGNOT_PER_GNOT;
  const frac = (v % UGNOT_PER_GNOT).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}

/**
 * Amount written so that parseAmount (and the web's parseGnot) read it back
 * exactly: like formatGnot, but exactly three decimals get a fourth zero
 * ("1.1250"), since "1.125" is refused as a possible thousands grouping.
 * Same as web/src/lib/ugnot.ts formatGnotInput (English).
 */
export function formatGnotInput(ugnot: number | bigint | string): string {
  const s = formatGnot(ugnot);
  const m = /^-?(\d+)\.(\d{3})$/.exec(s);
  return m && !/^0+$/.test(m[1]!) ? s + "0" : s;
}

function shorten(s: string): string {
  const t = s.trim();
  return t.length > 20 ? t.slice(0, 20) + "…" : t;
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
