// Strict input validators shared by the HTTP API, bots and chain client.
// They mirror the realm's own checks (validate.gno) so bad input is refused
// before any gas is spent.

import { bech32 } from "@scure/base";

export const PLATFORMS = ["discord", "telegram", "x"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** `<platform>:<numeric user id>`, 1-32 digits, no leading zero. */
export function isHandle(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = /^(discord|telegram|x):([1-9][0-9]{0,31})$/.exec(s);
  return m !== null;
}

export function makeHandle(platform: Platform, userId: string): string {
  const h = `${platform}:${userId}`;
  if (!isHandle(h)) throw new Error("bad platform user id");
  return h;
}

/** A canonical lowercase bech32 Gno.land user address (g1…, 20 bytes). */
export function isG1Address(s: unknown): s is string {
  if (typeof s !== "string" || s.length < 40 || s.length > 64) return false;
  if (s !== s.toLowerCase() || !s.startsWith("g1")) return false;
  try {
    const dec = bech32.decode(s as `${string}1${string}`);
    if (dec.prefix !== "g") return false;
    return bech32.fromWords(dec.words).length === 20;
  } catch {
    return false;
  }
}

/** 32 lowercase hex chars (16 random bytes). */
export function isIntentId(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-f]{32}$/.test(s);
}

export function isLowerHex(s: unknown, bytes: number): s is string {
  return typeof s === "string" && s.length === bytes * 2 && /^[0-9a-f]+$/.test(s);
}

/** Envelope ids are positive int64 in decimal, no leading zeros. */
export function isEnvelopeId(s: unknown): boolean {
  if (typeof s === "number") return Number.isSafeInteger(s) && s > 0;
  if (typeof s !== "string" || !/^[1-9][0-9]{0,18}$/.test(s)) return false;
  return BigInt(s) <= 9223372036854775807n;
}

/** Memo rules of the realm: ≤ 140 bytes UTF-8, no control or invisible characters. */
export const MAX_MEMO_BYTES = 140;

/**
 * Characters the realm refuses in memos (validate.gno mustMemo): C0 controls,
 * U+007F-U+009F, zero-width and bidi controls, BOM. U+200D (zero-width
 * joiner) is allowed: emoji sequences need it.
 */
const MEMO_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * Normalizes what people type: line breaks and tabs become single spaces,
 * runs of spaces collapse, ends are trimmed. Nothing else is removed: other
 * forbidden characters are refused by memoProblem, never silently changed.
 */
export function cleanMemo(s: string | undefined | null): string {
  if (!s) return "";
  // Only ASCII spaces are trimmed (String.trim would also drop e.g. a BOM,
  // which must be refused instead).
  return s.replace(/[\t\n\r]+/g, " ").replace(/ {2,}/g, " ").replace(/^ +| +$/g, "");
}

/** Why the realm would refuse this memo, or null when it is fine. */
export function memoProblem(s: string): "too_long" | "bad_chars" | null {
  if (LONE_SURROGATE.test(s)) return "bad_chars"; // would not encode as valid UTF-8
  if (MEMO_FORBIDDEN.test(s)) return "bad_chars";
  if (Buffer.byteLength(s, "utf8") > MAX_MEMO_BYTES) return "too_long";
  return null;
}

/**
 * A chat display name as stored and shown: control, bidi and invisible
 * formatting characters removed (a name could otherwise mirror the amount
 * shown next to it), trimmed, at most `max` characters.
 */
export function cleanName(s: string, max: number): string {
  // With the Unicode flag the surrogate range matches only incomplete
  // pairs, including a high surrogate left by the length cap.
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .trim().slice(0, max).replace(/[\ud800-\udfff]/gu, "");
}
