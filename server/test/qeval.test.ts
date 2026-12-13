import { RealmReader } from "../src/chain/realm.js";
import { RpcClient } from "../src/chain/rpc.js";
import { describe, expect, it } from "vitest";
import { gnoIntArg, gnoStringArg, parseQevalResult, qevalJSON, qevalString, unquoteGo } from "../src/chain/qeval.js";

describe("unquoteGo", () => {
  it("handles common escapes", () => {
    expect(unquoteGo(String.raw`"a\"b\\c\nd\te"`)).toBe('a"b\\c\nd\te');
  });
  it("handles \\x byte sequences forming UTF-8", () => {
    expect(unquoteGo(String.raw`"\xe2\x9c\x93"`)).toBe("✓");
  });
  it("handles \\u, \\U and octal", () => {
    expect(unquoteGo(String.raw`"é\U0001F680\101"`)).toBe("é🚀A");
  });
  it("keeps raw UTF-8", () => {
    expect(unquoteGo('"héllo 🚀"')).toBe("héllo 🚀");
  });
  it("rejects malformed input", () => {
    expect(() => unquoteGo('"abc')).toThrow();
    expect(() => unquoteGo('"a"b"')).toThrow();
    expect(() => unquoteGo(String.raw`"\q"`)).toThrow();
    expect(() => unquoteGo(String.raw`"\xZZ"`)).toThrow();
    expect(() => unquoteGo(String.raw`"\xff"`)).toThrow(); // invalid UTF-8
  });
});

describe("parseQevalResult", () => {
  it("parses real realm output (Config)", () => {
    const raw =
      '("{\\"admin\\":\\"g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5\\",\\"paused\\":false,\\"minAmount\\":100000}" string)';
    expect(qevalJSON(raw)).toEqual({ admin: "g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5", paused: false, minAmount: 100000 });
  });
  it("parses envelope arrays with escaped memos", () => {
    const raw = String.raw`("[{\"id\":1,\"memo\":\"say \\\"hi\\\" \\u0026 bye\"}]" string)`;
    expect(qevalJSON(raw)).toEqual([{ id: 1, memo: 'say "hi" & bye' }]);
  });
  it('treats "" as not found', () => {
    expect(qevalJSON('("" string)')).toBeNull();
    expect(qevalString('("" string)')).toBe("");
  });
  it("parses bool and int", () => {
    expect(parseQevalResult("(true bool)")).toEqual({ type: "bool", value: true });
    expect(parseQevalResult("(6 int64)")).toEqual({ type: "int", value: 6n });
    expect(parseQevalResult("(-3 int)")).toEqual({ type: "int", value: -3n });
  });
  it("parses a string containing spaces and parens", () => {
    expect(qevalString('("a (b) c" string)')).toBe("a (b) c");
  });
  it("rejects unexpected shapes", () => {
    expect(() => qevalString("(true bool)")).toThrow();
    expect(() => parseQevalResult("garbage")).toThrow();
    expect(() => qevalJSON('("not json" string)')).toThrow();
  });
});

describe("qeval arguments", () => {
  it("quotes safe strings and refuses injection", () => {
    expect(gnoStringArg("discord:123")).toBe('"discord:123"');
    expect(() => gnoStringArg('x") + Evil("')).toThrow();
    expect(() => gnoStringArg("a\\b")).toThrow();
    expect(() => gnoStringArg("a\nb")).toThrow();
    expect(() => gnoStringArg("`raw`")).toThrow();
  });
  it("formats ints", () => {
    expect(gnoIntArg(42)).toBe("42");
    expect(() => gnoIntArg(1.5)).toThrow();
  });
});

describe("queue snapshots from PendingOf", () => {
  function reader(value: string) {
    const rpc = new RpcClient("http://localhost");
    rpc.qeval = async () => `(${JSON.stringify(value)} string)`;
    return new RealmReader(rpc, "gno.land/r/test/flick");
  }

  it("accepts a confirmed empty queue and a populated one", async () => {
    for (const p of [{ count: 0, total: 0, ids: [] }, { count: 2, total: 300000, ids: [3, 5] }]) {
      expect(await reader(JSON.stringify(p)).pendingOf("discord:42")).toEqual(p);
    }
  });

  it.each(["", "null", "{}", '{"count":0,"total":100000,"ids":[4]}', '{"count":2,"total":200000,"ids":[3,3]}'])(
    "does not infer queue state from an incomplete reply (%s)", async value => {
      await expect(reader(value).pendingOf("discord:42")).rejects.toThrow("PendingOf");
    });
});
