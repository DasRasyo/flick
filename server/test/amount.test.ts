import { describe, expect, it } from "vitest";
import { formatGnot, parseAmount } from "../src/util/amount.js";

const limits = { minAmount: 100_000, maxAmount: 50_000_000 };
const ok = (s: string) => {
  const r = parseAmount(s);
  if (!r.ok) throw new Error(`expected ok for ${s}: ${r.error}`);
  return r.ugnot;
};

describe("parseAmount", () => {
  it.each([
    ["5", 5_000_000n],
    ["5.5", 5_500_000n],
    ["5,5", 5_500_000n],
    ["0.25 GNOT", 250_000n],
    ["0.25 gnot", 250_000n],
    ["5gnot", 5_000_000n],
    ["5GNOT", 5_000_000n],
    [" 12 ", 12_000_000n],
    [".5", 500_000n],
    ["0,5", 500_000n],
    ["0,250", 250_000n],
    ["2.1250", 2_125_000n],
    ["0,125", 125_000n],
    ["0.125", 125_000n],
    [",125", 125_000n],
    ["1,50", 1_500_000n],
    ["1,0000", 1_000_000n],
    ["1000", 1_000_000_000n],
    ["123456789.123456", 123_456_789_123_456n],
    ["0.000001", 1n],
    ["1.123456", 1_123_456n],
    ["0.1", 100_000n],
    ["0.3", 300_000n], // classic float trap
    ["49.999999", 49_999_999n],
    ["9223372036854.775807", 9223372036854775807n], // highest signed 64-bit ugnot amount
  ])("accepts %s", (s, want) => {
    expect(ok(s)).toBe(want);
  });

  it.each([
    "",
    "   ",
    "gnot",
    "abc",
    "-5",
    "+5",
    "1e5",
    "5.",
    "1,000", // ambiguous thousands separator
    "1.000",
    "1 000",
    "1.234,5",
    "1,234.5",
    "2.125", // could be 2125
    "12,345",
    "12,500",
    "9223372036854.775808",
    "900719925474099",
    "9007199254740993", // more than 15 whole digits
    "1.000.000",
    "1,000.5",
    "1.2.3",
    "0.0000001", // 7 decimals
    "0",
    "0.0",
    "5 ugnot",
    "5 atom",
    "５", // full-width digit
    "0x10",
    "Infinity",
    "NaN",
  ])("rejects %j", (s) => {
    expect(parseAmount(s).ok).toBe(false);
  });

  it("explains ambiguity (all grouping lookalikes, like the web parser)", () => {
    for (const s of ["1,000", "1.000", "1 000", "1,000.5", "1.000.000", "1.234,5", "12,345"]) {
      const r = parseAmount(s);
      expect(r).toMatchObject({ ok: false, code: "ambiguous" });
    }
    expect(parseAmount("5.")).toMatchObject({ ok: false, code: "incomplete" });
    expect(parseAmount("1.2.3")).toMatchObject({ ok: false, code: "not_amount" });
  });

  it("enforces realm min and max", () => {
    expect(parseAmount("0.1", limits)).toEqual({ ok: true, ugnot: 100_000n });
    expect(parseAmount("50", limits)).toEqual({ ok: true, ugnot: 50_000_000n });
    const lo = parseAmount("0.099999", limits);
    expect(lo.ok).toBe(false);
    if (!lo.ok) expect(lo.error).toBe("The minimum is 0.1 GNOT.");
    const hi = parseAmount("50.000001", limits);
    expect(hi.ok).toBe(false);
    if (!hi.ok) expect(hi.error).toBe("The maximum is 50 GNOT.");
  });
});

describe("formatGnot", () => {
  it.each([
    [5_000_000, "5"],
    [5_500_000n, "5.5"],
    [250_000, "0.25"],
    [1, "0.000001"],
    [0, "0"],
    [123_456_789n, "123.456789"],
  ])("%s → %s", (v, s) => {
    expect(formatGnot(v)).toBe(s);
  });
  it("round-trips", () => {
    for (const v of [1n, 10n, 999_999n, 1_000_001n, 50_000_000n]) expect(ok(formatGnot(v))).toBe(v);
  });
});
