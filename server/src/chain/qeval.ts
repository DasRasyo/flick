// Parsing of vm/qeval results and building of safe qeval expressions.
//
// qeval returns the Gno representation of the returned values, e.g.
//   ("{\"id\":1}" string)
//   (true bool)
//   (6 int64)
// String results are Go-quoted (strconv.Quote style).

export class QevalParseError extends Error {}

/** Unquotes a Go interpreted string literal (with surrounding quotes). */
export function unquoteGo(lit: string): string {
  if (lit.length < 2 || lit[0] !== '"' || lit[lit.length - 1] !== '"') {
    throw new QevalParseError("not a quoted string");
  }
  const body = lit.slice(1, -1);
  const out: number[] = [];
  const pushUtf8 = (s: string) => {
    for (const b of Buffer.from(s, "utf8")) out.push(b);
  };
  const hex = (s: string, i: number, n: number): number => {
    const h = s.slice(i, i + n);
    if (h.length !== n || !/^[0-9a-fA-F]+$/.test(h)) throw new QevalParseError("bad hex escape");
    return parseInt(h, 16);
  };
  let i = 0;
  while (i < body.length) {
    const c = body[i]!;
    if (c === '"') throw new QevalParseError("unescaped quote in string");
    if (c !== "\\") {
      // Copy a run of plain characters at once (keeps surrogate pairs intact).
      let j = i;
      while (j < body.length && body[j] !== "\\" && body[j] !== '"') j++;
      pushUtf8(body.slice(i, j));
      i = j;
      continue;
    }
    const e = body[i + 1];
    if (e === undefined) throw new QevalParseError("dangling backslash");
    i += 2;
    switch (e) {
      case "a": out.push(7); break;
      case "b": out.push(8); break;
      case "f": out.push(12); break;
      case "n": out.push(10); break;
      case "r": out.push(13); break;
      case "t": out.push(9); break;
      case "v": out.push(11); break;
      case "\\": out.push(92); break;
      case '"': out.push(34); break;
      case "'": out.push(39); break;
      case "x":
        out.push(hex(body, i, 2));
        i += 2;
        break;
      case "u": {
        const cp = hex(body, i, 4);
        i += 4;
        pushUtf8(String.fromCodePoint(cp));
        break;
      }
      case "U": {
        const cp = hex(body, i, 8);
        i += 8;
        if (cp > 0x10ffff) throw new QevalParseError("bad code point");
        pushUtf8(String.fromCodePoint(cp));
        break;
      }
      default: {
        if (e >= "0" && e <= "7") {
          const o = body.slice(i - 1, i + 2);
          if (!/^[0-7]{3}$/.test(o)) throw new QevalParseError("bad octal escape");
          const v = parseInt(o, 8);
          if (v > 255) throw new QevalParseError("bad octal escape");
          out.push(v);
          i += 2;
          break;
        }
        throw new QevalParseError(`unknown escape \\${e}`);
      }
    }
  }
  const buf = Buffer.from(out);
  const s = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  return s;
}

export type QevalValue =
  | { type: "string"; value: string }
  | { type: "bool"; value: boolean }
  | { type: "int"; value: bigint }
  | { type: string; value: string };

/** Parses a single-value qeval result such as `("x" string)` or `(true bool)`. */
export function parseQevalResult(raw: string): QevalValue {
  const s = raw.trim();
  if (!s.startsWith("(") || !s.endsWith(")")) throw new QevalParseError("unexpected qeval result shape");
  const inner = s.slice(1, -1);
  const sp = inner.lastIndexOf(" ");
  if (sp < 0) throw new QevalParseError("unexpected qeval result shape");
  const val = inner.slice(0, sp);
  const type = inner.slice(sp + 1);
  if (type === "string") return { type, value: unquoteGo(val) };
  if (type === "bool") {
    if (val !== "true" && val !== "false") throw new QevalParseError("bad bool");
    return { type, value: val === "true" };
  }
  if (/^u?int(8|16|32|64)?$/.test(type)) {
    if (!/^-?\d+$/.test(val)) throw new QevalParseError("bad int");
    return { type: "int", value: BigInt(val) };
  }
  return { type, value: val };
}

/** Parses a qeval result that must be a string. */
export function qevalString(raw: string): string {
  const v = parseQevalResult(raw);
  if (v.type !== "string") throw new QevalParseError(`expected string result, got ${v.type}`);
  return v.value as string;
}

/**
 * Parses a qeval string result holding JSON. Returns null for "" (the realm's
 * "not found").
 */
export function qevalJSON<T = unknown>(raw: string): T | null {
  const s = qevalString(raw);
  if (s === "") return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    throw new QevalParseError("qeval string is not JSON");
  }
}

/**
 * Quotes a string for use as a Gno string literal inside a qeval
 * expression. Only printable ASCII without quotes or backslashes is accepted:
 * every value we query (handles, addresses, hex ids) fits, and anything else
 * is refused rather than escaped.
 */
export function gnoStringArg(s: string): string {
  if (!/^[\x20-\x7e]*$/.test(s) || /["\\`]/.test(s) || s.length > 200) {
    throw new QevalParseError("refusing unsafe qeval string argument");
  }
  return `"${s}"`;
}

/** Formats an integer qeval argument. */
export function gnoIntArg(n: number | bigint): string {
  const b = typeof n === "bigint" ? n : BigInt(n);
  if (typeof n === "number" && !Number.isSafeInteger(n)) throw new QevalParseError("unsafe integer");
  return b.toString();
}
