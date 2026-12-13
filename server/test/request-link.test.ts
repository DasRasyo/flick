// Every /request link the bot builds must be read back by the web's /pay page
// exactly as meant. The web's rules are copied here (web/src/pages/pay.ts
// parsePayParams, web/src/lib/ugnot.ts parseGnot, web/src/lib/bech32.ts
// normalizeAddress, web/src/lib/util.ts isRef/memoOk) so a drift on either
// side shows up as a failing test.

import { bech32 } from "@scure/base";
import { afterEach, describe, expect, it } from "vitest";
import { formatGnot, formatGnotInput, parseAmount } from "../src/util/amount.js";
import { memoProblem } from "../src/util/validate.js";
import { ADDR_BOB } from "./fakes.js";
import { makeCore } from "./helpers.js";

// ---- copy of the web rule set ------------------------------------------------

type WebParse = { ok: true; ugnot: bigint } | { ok: false; error: string };

function webParseGnot(input: string): WebParse {
  let s = input.trim();
  if (s === "") return { ok: false, error: "empty" };
  s = s.replace(/\s*gnot$/i, "").trim();
  if (s === "") return { ok: false, error: "empty" };
  if (s.startsWith("-")) return { ok: false, error: "negative" };
  if (/\d\s+\d/.test(s) || (/^\d+([.,\s]\d{3})+([.,]\d*)?$/.test(s) && /[.,\s].*[.,\s]/.test(s))) {
    return { ok: false, error: "ambiguous" };
  }
  const m = /^(\d*)([.,])?(\d*)$/.exec(s);
  if (!m) return { ok: false, error: "format" };
  const whole = m[1] ?? "";
  const sep = m[2];
  const frac = m[3] ?? "";
  if (whole === "" && frac === "") return { ok: false, error: "format" };
  if (sep && frac === "") return { ok: false, error: "format" };
  if (sep && frac.length === 3 && whole !== "" && !/^0+$/.test(whole)) return { ok: false, error: "ambiguous" };
  if (frac.length > 6) return { ok: false, error: "decimals" };
  if (whole.length > 15) return { ok: false, error: "format" };
  const ugnot = BigInt(whole === "" ? "0" : whole) * 1_000_000n + BigInt((frac + "000000").slice(0, 6));
  if (ugnot === 0n) return { ok: false, error: "zero" };
  return { ok: true, ugnot };
}

function webNormalizeAddress(input: string): string | null {
  const s = input.trim();
  if (s.length < 8 || s.length > 90) return null;
  const lower = s.toLowerCase();
  if (s !== lower && s !== s.toUpperCase()) return null;
  try {
    const { prefix, words } = bech32.decode(lower as `${string}1${string}`);
    if (prefix !== "g") return null;
    if (bech32.fromWords(words).length !== 20) return null;
    return lower;
  } catch {
    return null;
  }
}

const webIsRef = (s: string) => /^[A-Za-z0-9_-]{1,64}$/.test(s);

function webParsePayParams(q: URLSearchParams): { to: string; amount: bigint | null; ref: string; note: string } | null {
  const to = webNormalizeAddress(q.get("to") ?? "");
  const ref = q.get("ref") ?? "";
  if (!to || !webIsRef(ref)) return null;
  let amount: bigint | null = null;
  const a = q.get("amount");
  if (a !== null && a !== "") {
    const m = /^(\d+)ugnot$/.exec(a);
    if (m && m[1]) amount = BigInt(m[1]);
    else {
      const r = webParseGnot(a);
      if (!r.ok) return null;
      amount = r.ugnot;
    }
    if (amount <= 0n) return null;
  }
  let note = (q.get("note") ?? "").trim();
  if (memoProblem(note) !== null) note = "";
  return { to, amount, ref, note };
}

// -----------------------------------------------------------------------------

let env: ReturnType<typeof makeCore>;
afterEach(() => env?.store.close());

describe("formatGnotInput", () => {
  it.each([
    [1_125_000n, "1.1250"],
    [2_125_000n, "2.1250"],
    [1_000_000_000n, "1000"],
    [125_000n, "0.125"], // a zero whole part is never a grouping
    [1_500_000n, "1.5"],
    [1_123_400n, "1.1234"],
    [1_000_001n, "1.000001"],
    [5_000_000n, "5"],
  ])("%s → %s, read back exactly by both parsers", (ugnot, text) => {
    expect(formatGnotInput(ugnot)).toBe(text);
    expect(parseAmount(text)).toEqual({ ok: true, ugnot });
    expect(webParseGnot(text)).toEqual({ ok: true, ugnot });
  });

  it("plain formatGnot of exactly three decimals would be refused (the bug this fixes)", () => {
    expect(formatGnot(1_125_000n)).toBe("1.125");
    expect(webParseGnot("1.125")).toEqual({ ok: false, error: "ambiguous" });
  });
});

describe("/request links round-trip through the web's parsePayParams", () => {
  const typed = ["1,125", "1.1250", "2,125 GNOT", "0,125", "1000", "12.5", "0.1", "3", "999999.999999", "1,000001", "7.010"];

  it.each(typed)("amount typed as %j", async (text) => {
    env = makeCore();
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    const expected = parseAmount(text);
    const r = await env.core.requestLink("telegram", "222", text, "lunch & co");
    if (!expected.ok) {
      expect(r.ok).toBe(false);
      return;
    }
    if (!r.ok) throw new Error(r.error);
    const u = new URL(r.url);
    const pay = webParsePayParams(u.searchParams);
    expect(pay).toEqual({ to: ADDR_BOB, amount: expected.ugnot, ref: u.searchParams.get("ref"), note: "lunch & co" });
    expect(pay!.amount).toBe(r.amount);
  });

  it("every amount from 0.1 to 3 in steps of 0.0005 round-trips", async () => {
    env = makeCore();
    env.chain.bindings.set("discord:222", ADDR_BOB);
    for (let ugnot = 100_000n; ugnot <= 3_000_000n; ugnot += 500n) {
      const q = new URLSearchParams({ to: ADDR_BOB, amount: formatGnotInput(ugnot), ref: "abc" });
      expect(webParsePayParams(q)?.amount, String(ugnot)).toBe(ugnot);
    }
    const r = await env.core.requestLink("discord", "222", "1,1250", "");
    if (!r.ok) throw new Error(r.error);
    expect(new URL(r.url).searchParams.get("amount")).toBe("1.1250");
    expect(new URL(r.url).searchParams.has("note")).toBe(false);
  });
});
