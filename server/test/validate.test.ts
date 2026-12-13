import { describe, expect, it } from "vitest";
import { cleanMemo, memoProblem, isEnvelopeId, isG1Address, isHandle, isIntentId, cleanName } from "../src/util/validate.js";
import { ADDR_BOB } from "./fakes.js";

describe("validators", () => {
  it("g1 addresses (bech32 checksum)", () => {
    expect(isG1Address(ADDR_BOB)).toBe(true);
    expect(isG1Address(ADDR_BOB.slice(0, -1) + (ADDR_BOB.endsWith("g") ? "h" : "g"))).toBe(false);
    expect(isG1Address(ADDR_BOB.toUpperCase())).toBe(false);
    expect(isG1Address("cosmos1z2plytve3346nrmxpp3sstwy3a64zqfgm3sjsg")).toBe(false);
    expect(isG1Address("")).toBe(false);
    expect(isG1Address(42)).toBe(false);
  });
  it("handles", () => {
    expect(isHandle("discord:123456789012345678")).toBe(true);
    expect(isHandle("telegram:42")).toBe(true);
    expect(isHandle("x:1")).toBe(true);
    for (const h of ["discord:0", "discord:012", "slack:1", "discord:", "discord:12a", "Discord:1", "discord:" + "1".repeat(33)]) {
      expect(isHandle(h)).toBe(false);
    }
  });
  it("intent ids and envelope ids", () => {
    expect(isIntentId("0123456789abcdef0123456789abcdef")).toBe(true);
    expect(isIntentId("0123456789ABCDEF0123456789abcdef")).toBe(false);
    expect(isEnvelopeId(1)).toBe(true);
    expect(isEnvelopeId("42")).toBe(true);
    for (const v of [0, -1, 1.5, "042", "", "1e3", "9223372036854775808", null]) expect(isEnvelopeId(v)).toBe(false);
  });
  it("memos: line breaks become spaces, other forbidden characters are refused (not removed)", () => {
    expect(cleanMemo("a\nb\r\n\tc  d ")).toBe("a b c d");
    expect(cleanMemo(undefined)).toBe("");
    expect(cleanMemo("\ufeffa")).toBe("\ufeffa");
    expect(memoProblem(cleanMemo("a\u0000c"))).toBe("bad_chars");
    expect(memoProblem("👩\u200d💻 ok")).toBeNull();
    for (const c of ["\u0085", "\u009f", "\u200b", "\u200c", "\u200e", "\u200f", "\u202a", "\u202e", "\u2066", "\u2069", "\ufeff", "\udc00"]) {
      expect(memoProblem("x" + c)).toBe("bad_chars");
    }
    expect(memoProblem("a".repeat(140))).toBeNull();
    expect(memoProblem("a".repeat(141))).toBe("too_long");
  });
});

describe("cleanName", () => {
  it("never cuts a display name in the middle of an emoji", () => {
    expect(cleanName("x".repeat(99) + "🌍", 100)).toBe("x".repeat(99));
    expect(cleanName("x".repeat(98) + "🌍", 100)).toBe("x".repeat(98) + "🌍");
    expect(cleanName("A\udfffB", 100)).toBe("AB");
  });

  it("removes bidi, invisible and control characters, trims and caps", () => {
    expect(cleanName("Bob \u202Eevil\u200b", 100)).toBe("Bob evil");
    expect(cleanName("  \u2066Ayşe\u2069  ", 100)).toBe("Ayşe");
    expect(cleanName("x".repeat(200), 100)).toHaveLength(100);
    expect(cleanName("👨‍👩‍👧", 100)).toBe("👨‍👩‍👧"); // ZWJ (U+200D) kept for emoji
  });
});
