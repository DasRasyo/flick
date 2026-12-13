import { bech32 } from '@scure/base';

/**
 * Validates a Gno address (bech32, prefix "g", 20-byte payload) and returns it
 * in canonical lowercase form, or null. All-uppercase input is accepted (it is
 * valid bech32); mixed case is not.
 */
export function normalizeAddress(input: string): string | null {
  const s = input.trim();
  if (s.length < 8 || s.length > 90) return null;
  const lower = s.toLowerCase();
  if (s !== lower && s !== s.toUpperCase()) return null;
  try {
    const { prefix, words } = bech32.decode(lower as `${string}1${string}`);
    if (prefix !== 'g') return null;
    const bytes = bech32.fromWords(words);
    if (bytes.length !== 20) return null;
    return lower;
  } catch {
    return null;
  }
}

export function isAddress(input: string): boolean {
  return normalizeAddress(input) !== null;
}

/** g1abcd…wxyz */
export function shortAddress(addr: string, head = 6, tail = 4): string {
  if (addr.length <= head + tail + 1) return addr;
  return `${addr.slice(0, head)}…${addr.slice(-tail)}`;
}
