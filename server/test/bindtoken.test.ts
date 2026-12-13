import { afterEach, describe, expect, it } from "vitest";
import { BotStore } from "../src/bot/store.js";
import { BindTokens } from "../src/util/bindtoken.js";

const SECRET = "x".repeat(32);
const T0 = 1_800_000_000;

describe("bind tokens", () => {
  const tokens = new BindTokens(SECRET, 600);

  it("round-trips", () => {
    const { token, payload } = tokens.issue("discord:123", T0);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const v = tokens.verify(token, T0 + 10);
    expect(v).toEqual({ ok: true, payload });
    expect(payload.expiry).toBe(T0 + 600);
    expect(payload.nonce).toMatch(/^[0-9a-f]{32}$/);
  });

  it("expires after 10 minutes", () => {
    const { token } = tokens.issue("telegram:5", T0);
    expect(tokens.verify(token, T0 + 599).ok).toBe(true);
    expect(tokens.verify(token, T0 + 600)).toEqual({ ok: false, error: "expired" });
  });

  it("rejects tampering and other secrets", () => {
    const { token } = tokens.issue("discord:123", T0);
    const [p, m] = token.split(".") as [string, string];
    const forged = Buffer.from(Buffer.from(p, "base64url").toString().replace("discord:123", "discord:999")).toString("base64url");
    expect(tokens.verify(`${forged}.${m}`, T0).ok).toBe(false);
    expect(new BindTokens("y".repeat(32)).verify(token, T0)).toEqual({ ok: false, error: "bad_signature" });
    expect(tokens.verify(`${p}.${m.slice(0, -2)}`, T0).ok).toBe(false);
  });

  it("rejects garbage", () => {
    for (const t of [undefined, 5, "", "a", "a.b.c", "!!.??", "a".repeat(400)]) {
      expect(tokens.verify(t as unknown, T0).ok).toBe(false);
    }
  });

  it("refuses short secrets and bad handles", () => {
    expect(() => new BindTokens("short")).toThrow();
    expect(() => tokens.issue("discord:0123", T0)).toThrow();
  });

  describe("single use (nonce store)", () => {
    let store: BotStore;
    afterEach(() => store.close());
    it("consumes a nonce once, and can release it", () => {
      store = new BotStore(":memory:");
      expect(store.consumeNonce("ab".repeat(16), T0 + 600)).toBe(true);
      expect(store.consumeNonce("ab".repeat(16), T0 + 600)).toBe(false);
      store.releaseNonce("ab".repeat(16));
      expect(store.consumeNonce("ab".repeat(16), T0 + 600)).toBe(true);
      store.purge(T0 + 10_000, 86400);
      expect(store.consumeNonce("ab".repeat(16), T0 + 600)).toBe(true); // purged after expiry
    });
  });
});
