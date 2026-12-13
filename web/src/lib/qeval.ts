// Parsing of vm/qeval results. A Gno function returning a string comes back
// as `("<Go-quoted string>" string)`; the realm's JSON lives inside that
// Go string literal.

export class QevalFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QevalFormatError';
  }
}

const utf8 = new TextEncoder();

/**
 * Unquotes a Go interpreted string literal (including the surrounding double
 * quotes). Handles every Go escape: \a \b \f \n \r \t \v \\ \" \' \xHH \ooo
 * \uHHHH \UHHHHHHHH. Byte escapes are collected as raw bytes and decoded as
 * UTF-8 at the end, like Go does.
 */
export function unquoteGo(lit: string): string {
  if (lit.length < 2 || lit[0] !== '"' || lit[lit.length - 1] !== '"') {
    throw new QevalFormatError('not a quoted string');
  }
  const body = lit.slice(1, -1);
  const out: number[] = [];
  const pushStr = (s: string) => {
    for (const b of utf8.encode(s)) out.push(b);
  };
  const simple: Record<string, number> = {
    a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34, "'": 39,
  };
  let i = 0;
  while (i < body.length) {
    const c = body[i]!;
    if (c === '"') throw new QevalFormatError('unescaped quote');
    if (c !== '\\') {
      const cp = body.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      pushStr(ch);
      i += ch.length;
      continue;
    }
    const e = body[i + 1];
    if (e === undefined) throw new QevalFormatError('dangling backslash');
    if (e in simple) {
      out.push(simple[e]!);
      i += 2;
    } else if (e === 'x') {
      const hex = body.slice(i + 2, i + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new QevalFormatError('bad \\x escape');
      out.push(parseInt(hex, 16));
      i += 4;
    } else if (e >= '0' && e <= '7') {
      const oct = body.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(oct)) throw new QevalFormatError('bad octal escape');
      const v = parseInt(oct, 8);
      if (v > 255) throw new QevalFormatError('octal escape out of range');
      out.push(v);
      i += 4;
    } else if (e === 'u' || e === 'U') {
      const n = e === 'u' ? 4 : 8;
      const hex = body.slice(i + 2, i + 2 + n);
      if (hex.length !== n || !/^[0-9a-fA-F]+$/.test(hex)) throw new QevalFormatError('bad unicode escape');
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new QevalFormatError('bad code point');
      pushStr(String.fromCodePoint(cp));
      i += 2 + n;
    } else {
      throw new QevalFormatError(`unknown escape \\${e}`);
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(out));
}

/** Extracts the string from `("..." string)`. */
export function parseQevalString(raw: string): string {
  const s = raw.trim();
  const m = /^\(\s*("(?:[^"\\]|\\.)*")\s+string\s*\)$/s.exec(s);
  if (!m || !m[1]) throw new QevalFormatError('unexpected qeval result: ' + s.slice(0, 80));
  return unquoteGo(m[1]);
}

/** Extracts the boolean from `(true bool)`. */
export function parseQevalBool(raw: string): boolean {
  const m = /^\(\s*(true|false)\s+bool\s*\)$/.exec(raw.trim());
  if (!m) throw new QevalFormatError('unexpected qeval result: ' + raw.trim().slice(0, 80));
  return m[1] === 'true';
}

/** Extracts an integer from `(42 int64)` / `(42 int)`; also used for tx return data. */
export function parseQevalInt(raw: string): bigint {
  const m = /^\(\s*(-?\d+)\s+u?int(?:8|16|32|64)?\s*\)/.exec(raw.trim());
  if (!m || !m[1]) throw new QevalFormatError('unexpected qeval result: ' + raw.trim().slice(0, 80));
  return BigInt(m[1]);
}

/** Parses a JSON-returning query. "" (not found) becomes null. */
export function parseQevalJSON<T>(raw: string): T | null {
  const s = parseQevalString(raw);
  if (s === '') return null;
  try {
    // For large integer coin totals, use the original JSON digits when
    // available. Older engines must not silently pass rounded values on.
    return JSON.parse(s, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value === 'number' && !Number.isSafeInteger(value) && Number.isInteger(value)) {
        if (context?.source && /^-?\d+$/.test(context.source)) return context.source;
        throw new QevalFormatError('imprecise realm number');
      }
      return value;
    }) as T;
  } catch {
    throw new QevalFormatError('realm returned invalid JSON');
  }
}

/** Decodes base64 to a UTF-8 string. */
export function base64ToText(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function textToBase64(text: string): string {
  const bytes = utf8.encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * Quotes a value for use inside a qeval expression. Only plain printable
 * ASCII without quotes/backslashes is allowed: every caller passes validated
 * addresses, handles, refs or hex.
 */
export function goStringArg(s: string): string {
  if (!/^[\x20-\x7e]*$/.test(s) || /["\\]/.test(s)) {
    throw new Error('unsafe query argument');
  }
  return `"${s}"`;
}

export function intArg(n: number | bigint): string {
  const v = BigInt(n);
  if (v < 0n || v > 9_007_199_254_740_991n) throw new Error('bad integer argument');
  return v.toString();
}
