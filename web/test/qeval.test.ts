import { describe, expect, it } from 'vitest';
import {
  base64ToText,
  goStringArg,
  parseQevalBool,
  parseQevalInt,
  parseQevalJSON,
  parseQevalString,
  textToBase64,
  unquoteGo,
} from '../src/lib/qeval';

// Real responses captured from the local gnodev chain (base64 Data field).
const CONFIG_B64 =
  'KCJ7XCJhZG1pblwiOlwiZzFqZzhtdHV0dTlraGhmd2M0bnhtdWhjcGZ0ZjBwYWpkaGZ2c3FmNVwiLFwicGF1c2VkXCI6ZmFsc2UsXCJwa2dQYXRoXCI6XCJnbm8ubGFuZC9yL3Rlc3QvZmxpY2tcIixcImFwcFVSTFwiOlwiXCIsXCJtYXhBbW91bnRcIjo1MDAwMDAwMCxcIm1pbkFtb3VudFwiOjEwMDAwMCxcIm1pbkZlZVwiOjIwMDAwLFwiZGVmYXVsdEV4cGlyeUhvdXJzXCI6MTY4LFwibWF4RXhwaXJ5SG91cnNcIjo3MjAsXCJtYXhQZW5kaW5nUGVySGFuZGxlXCI6MjAwMDAwMDAwLFwibWF4UGVuZGluZ0NvdW50XCI6MTAwLFwiYmluZERhaWx5Q2FwXCI6MTAwMDAwMDAwMCxcImJpbmRXaW5kb3dVc2VkXCI6NDAwMDAwMH0iIHN0cmluZyk=';
const ENVELOPE_B64 =
  'KCJ7XCJpZFwiOjEsXCJraW5kXCI6XCJsaW5rXCIsXCJzZW5kZXJcIjpcImcxcTl0MG1mZDMyNnhqd3Z3a3k2Z3U0dTd2cDIzbXN3bTZubm1qcGRcIixcImFtb3VudFwiOjEwMDAwMDAsXCJmZWVcIjoyMDAwMCxcImNyZWF0ZWRcIjoxNzk3MDIyMTcyLFwiZXhwaXJlc1wiOjE3OTc2MjY5NzIsXCJleHBpcmVkXCI6ZmFsc2UsXCJrZXlcIjpcIjY0NDFjYTczNjU1ODg3OTNlOTc0MDJkMWRlNDFiMzc5ZWE0ZTNhZDE2MTNkYWZjMjJjYTk5MmFmYjZhN2Q2YWNcIixcIm1lbW9cIjpcImhlbGxvXCJ9IiBzdHJpbmcp';
const EMPTY_B64 = 'KCIiIHN0cmluZyk=';
const EMPTY_LIST_B64 = 'KCJbXSIgc3RyaW5nKQ==';

describe('qeval parser', () => {
  it('parses a real Config() response', () => {
    const c = parseQevalJSON<Record<string, unknown>>(base64ToText(CONFIG_B64));
    expect(c).not.toBeNull();
    expect(c!.pkgPath).toBe('gno.land/r/test/flick');
    expect(c!.minFee).toBe(20000);
    expect(c!.paused).toBe(false);
  });

  it('parses a real EnvelopeOf() response', () => {
    const e = parseQevalJSON<Record<string, unknown>>(base64ToText(ENVELOPE_B64));
    expect(e).toMatchObject({ id: 1, kind: 'link', amount: 1000000, fee: 20000, memo: 'hello', expired: false });
  });

  it('treats "" as not found and [] as an empty list', () => {
    expect(parseQevalJSON(base64ToText(EMPTY_B64))).toBeNull();
    expect(parseQevalJSON(base64ToText(EMPTY_LIST_B64))).toEqual([]);
  });

  it('tolerates surrounding whitespace / trailing newline', () => {
    expect(parseQevalString('  ("abc" string)\n\n')).toBe('abc');
  });

  it('unquotes every Go escape', () => {
    expect(unquoteGo('"a\\"b\\\\c"')).toBe('a"b\\c');
    expect(unquoteGo('"\\n\\t\\r\\a\\b\\f\\v\\\'"')).toBe('\n\t\r\x07\b\f\v\'');
    expect(unquoteGo('"\\u00e7\\U0001F600"')).toBe('ç😀');
    expect(unquoteGo('"\\xc3\\xa7"')).toBe('ç'); // bytes reassembled as UTF-8
    expect(unquoteGo('"\\303\\247"')).toBe('ç'); // octal bytes
    expect(unquoteGo('"şeker ğ 😀"')).toBe('şeker ğ 😀'); // raw UTF-8 kept
  });

  it('preserves raw digits for payment totals above the safe integer range', () => {
    const raw = '(' + JSON.stringify('{"total":9007199254740993,"count":2}') + ' string)';
    expect(parseQevalJSON(raw)).toEqual({ total: '9007199254740993', count: 2 });
  });

  it('keeps JSON escapes intact inside the Go string', () => {
    const goLit = '("{\\"memo\\":\\"a\\\\\\"b\\\\\\\\c \\\\u2028\\"}" string)';
    const v = parseQevalJSON<{ memo: string }>(goLit);
    expect(v!.memo).toBe('a"b\\c  ');
  });

  it('rejects malformed input', () => {
    expect(() => parseQevalString('("abc" int64)')).toThrow();
    expect(() => parseQevalString('"abc"')).toThrow();
    expect(() => parseQevalString('("a"b" string)')).toThrow();
    expect(() => unquoteGo('"\\q"')).toThrow();
    expect(() => unquoteGo('"\\x4"')).toThrow();
    expect(() => parseQevalJSON('("{not json" string)')).toThrow();
  });

  it('parses bools and ints', () => {
    expect(parseQevalBool('(true bool)')).toBe(true);
    expect(parseQevalBool('(false bool)\n')).toBe(false);
    expect(parseQevalInt('(42 int64)\n\n')).toBe(42n);
    expect(parseQevalInt('(7 int)')).toBe(7n);
    expect(() => parseQevalInt('("7" string)')).toThrow();
  });

  it('round-trips base64 text including UTF-8', () => {
    const s = 'gno.land/r/test/flick.EnvelopesBy("g1…ç")';
    expect(base64ToText(textToBase64(s))).toBe(s);
  });

  it('only quotes safe query arguments', () => {
    expect(goStringArg('g1abc')).toBe('"g1abc"');
    expect(() => goStringArg('a"); evil(')).toThrow();
    expect(() => goStringArg('a\\b')).toThrow();
    expect(() => goStringArg('ç')).toThrow();
  });
});
