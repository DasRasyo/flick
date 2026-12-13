import { describe, expect, it } from "vitest";
import { isLocalOrPrivateHost, loadConfig } from "../src/config.js";

/** The least a public-network (onyx-1 / gnoland-1) configuration needs. */
const PROD = {
  WEB_URL: "https://flick.example",
  REALM_PATH: "gno.land/r/example/flick",
  RPC_URL: "https://rpc.gno.land:443",
  GNOKEY_PASSWORD: "pw",
  BIND_SECRET: "x".repeat(32),
};

describe("config", () => {
  it("TRUST_PROXY_HOPS, with backward-compatible TRUST_PROXY=true", () => {
    expect(loadConfig({}).trustProxyHops).toBe(0);
    expect(loadConfig({ TRUST_PROXY_HOPS: "2" }).trustProxyHops).toBe(2);
    const legacy = loadConfig({ TRUST_PROXY: "true" });
    expect(legacy.trustProxyHops).toBe(1);
    expect(legacy.warnings.join(" ")).toMatch(/TRUST_PROXY_HOPS/);
    expect(loadConfig({ TRUST_PROXY: "false" }).warnings).toEqual([]);
    expect(() => loadConfig({ TRUST_PROXY_HOPS: "yes" })).toThrow();
  });
  it("GNOWEB_URL defaults per chain id", () => {
    expect(loadConfig({ CHAIN_ID: "dev" }).gnowebUrl).toBe("http://127.0.0.1:8888");
    expect(loadConfig({ ...PROD, CHAIN_ID: "onyx-1" }).gnowebUrl).toBe("https://onyx.testnets.gno.land");
    expect(loadConfig({ ...PROD, CHAIN_ID: "gnoland-1" }).gnowebUrl).toBe("https://gno.land");
    expect(loadConfig({ CHAIN_ID: "other" }).gnowebUrl).toBe("");
    expect(loadConfig({ CHAIN_ID: "other", GNOWEB_URL: "https://x.example/" }).gnowebUrl).toBe("https://x.example");
    expect(() => loadConfig({ GNOWEB_URL: "javascript:alert(1)" })).toThrow();
  });
  it("gas balance minimum, invite links and the simulation cap", () => {
    const c = loadConfig({ DISCORD_INVITE_URL: "https://discord.com/x", TELEGRAM_BOT_URL: "https://t.me/FlickBot" });
    expect(c.minGasBalanceUgnot).toBe(500_000n);
    expect(c.simulateGasCap).toBe(100_000_000);
    expect(c.discordInviteUrl).toBe("https://discord.com/x");
    expect(c.telegramBotUrl).toBe("https://t.me/FlickBot");
    expect(loadConfig({ MIN_GAS_BALANCE_UGNOT: "0" }).minGasBalanceUgnot).toBe(0n);
    expect(() => loadConfig({ MIN_GAS_BALANCE_UGNOT: "-1" })).toThrow();
  });
  it("WEB_URL default and the gas price maximum", () => {
    const c = loadConfig({});
    expect(c.webUrl).toBe("http://127.0.0.1:5173");
    expect(c.webOrigin).toBe("http://127.0.0.1:5173");
    expect(c.maxGasPrice).toEqual({ amount: 15n, gas: 1000n });
    expect(loadConfig({ MAX_GAS_PRICE_UGNOT_PER_1000: "25" }).maxGasPrice).toEqual({ amount: 25n, gas: 1000n });
    expect(() => loadConfig({ MAX_GAS_PRICE_UGNOT_PER_1000: "0" })).toThrow();
    expect(loadConfig({ GAS_PRICE: "0.016" }).warnings.join(" ")).toMatch(/MAX_GAS_PRICE_UGNOT_PER_1000/);
    expect(loadConfig({ GAS_PRICE: "0.015" }).warnings).toEqual([]);
  });
  it(".env.example uses the same WEB_URL default", async () => {
    const fs = await import("node:fs");
    const ex = fs.readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    expect(ex).toMatch(/^WEB_URL=http:\/\/127\.0\.0\.1:5173$/m);
    expect(ex).toMatch(/^MAX_GAS_PRICE_UGNOT_PER_1000=15$/m);
  });
  it("RPC_URL must be an http(s) URL", () => {
    expect(loadConfig({}).rpcUrl).toBe("http://127.0.0.1:26657");
    expect(loadConfig({ RPC_URL: "https://rpc.gno.land:443/" }).rpcUrl).toBe("https://rpc.gno.land"); // default port dropped
    expect(() => loadConfig({ RPC_URL: "rpc.gno.land:443" })).toThrow(/RPC_URL/);
    expect(() => loadConfig({ RPC_URL: "tcp://127.0.0.1:26657" })).toThrow(/RPC_URL must be http/);
    expect(() => loadConfig({ WEB_URL: "not a url" })).toThrow(/WEB_URL/);
  });
  it("WEB_URL and RPC_URL are normalized; query, fragment and credentials refused", () => {
    expect(loadConfig({ WEB_URL: "https://flick.example/app/" }).webUrl).toBe("https://flick.example/app");
    expect(loadConfig({ WEB_URL: "https://flick.example///" }).webUrl).toBe("https://flick.example");
    expect(loadConfig({ WEB_URL: "HTTPS://Flick.Example" }).webUrl).toBe("https://flick.example");
    // The URL parser reads "http:/host" as http://host/: kept that way, never verbatim.
    const odd = loadConfig({ WEB_URL: "http:/flick.example" });
    expect(odd.webUrl).toBe("http://flick.example");
    expect(odd.webOrigin).toBe("http://flick.example");
    expect(loadConfig({ RPC_URL: "http:/127.0.0.1:26657" }).rpcUrl).toBe("http://127.0.0.1:26657");
    expect(loadConfig({ RPC_URL: "https://rpc.example/gno/" }).rpcUrl).toBe("https://rpc.example/gno");
    expect(() => loadConfig({ WEB_URL: "https://flick.example/app?ref=x" })).toThrow(/WEB_URL must not contain a query/);
    expect(() => loadConfig({ WEB_URL: "https://flick.example/#/" })).toThrow(/fragment/);
    expect(() => loadConfig({ WEB_URL: "https://flick.example/?" })).toThrow(/query/);
    expect(() => loadConfig({ RPC_URL: "http://127.0.0.1:26657?x=1" })).toThrow(/RPC_URL must not contain a query/);
    expect(() => loadConfig({ RPC_URL: "https://u:p@rpc.example" })).toThrow(/RPC_URL must not contain a user name/);
    expect(() => loadConfig({ WEB_URL: "https://u:p@flick.example" })).toThrow(/WEB_URL must not contain a user name/);
    // Other links (e.g. a bot URL with ?startgroup) keep their query.
    expect(loadConfig({ TELEGRAM_BOT_URL: "https://t.me/FlickBot?startgroup" }).telegramBotUrl).toBe("https://t.me/FlickBot?startgroup");
  });
  it("bot tokens are trimmed", () => {
    const c = loadConfig({ DISCORD_TOKEN: " d.tok \n", TELEGRAM_TOKEN: "\t123:abc " });
    expect(c.discordToken).toBe("d.tok");
    expect(c.telegramToken).toBe("123:abc");
    expect(loadConfig({ DISCORD_TOKEN: "   " }).discordToken).toBe("");
  });
  it("public networks refuse dev settings", () => {
    for (const CHAIN_ID of ["onyx-1", "gnoland-1"]) {
      expect(() => loadConfig({ ...PROD, CHAIN_ID, REALM_PATH: "" })).toThrow(/REALM_PATH/);
      expect(() => loadConfig({ ...PROD, CHAIN_ID, REALM_PATH: "gno.land/r/test/flick" })).toThrow(/REALM_PATH/);
      expect(loadConfig({ ...PROD, CHAIN_ID }).webUrl).toBe("https://flick.example");
      expect(() => loadConfig({ ...PROD, CHAIN_ID, WEB_URL: "http://flick.example" })).toThrow(/WEB_URL must be https/);
      expect(() => loadConfig({ ...PROD, CHAIN_ID, WEB_URL: "https://localhost:5173" })).toThrow(/not localhost/);
      expect(() => loadConfig({ ...PROD, CHAIN_ID, WEB_URL: "https://127.0.0.1" })).toThrow(/not localhost/);
      expect(() => loadConfig({ ...PROD, CHAIN_ID, WEB_URL: "" })).toThrow(/WEB_URL must be https/); // dev default
      expect(() => loadConfig({ ...PROD, CHAIN_ID, RPC_URL: "" })).toThrow(/RPC_URL must be set explicitly/);
      expect(() => loadConfig({ ...PROD, CHAIN_ID, GNOKEY_PASSWORD: "" })).toThrow(/GNOKEY_PASSWORD/);
      // Required only when a bot is enabled: a relay-only operator needs none.
      expect(() => loadConfig({ ...PROD, CHAIN_ID, BIND_SECRET: "", DISCORD_TOKEN: "t" })).toThrow(/BIND_SECRET/);
      expect(() => loadConfig({ ...PROD, CHAIN_ID, BIND_SECRET: "", DISCORD_TOKEN: "", TELEGRAM_TOKEN: "" })).not.toThrow();
    }
    // Dev and other chain ids keep the local defaults.
    expect(() => loadConfig({ CHAIN_ID: "dev" })).not.toThrow();
    expect(() => loadConfig({ CHAIN_ID: "test5" })).not.toThrow();
  });
  it(".env.example is a valid dev configuration", async () => {
    const fs = await import("node:fs");
    const ex = fs.readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    const env: Record<string, string> = {};
    for (const m of ex.matchAll(/^([A-Z_0-9]+)=(.*)$/gm)) env[m[1]!] = m[2]!;
    expect(env.CHAIN_ID).toBe("dev");
    expect(() => loadConfig(env)).not.toThrow();
  });
});

describe("isLocalOrPrivateHost", () => {
  it("catches loopback, private and tricky forms", () => {
    for (const h of ["localhost.", "LOCALHOST", "foo.localhost.", "[::]", "[::ffff:127.0.0.1]", "127.0.0.2", "10.0.0.5", "192.168.1.2", "172.20.0.1", "[::1]", "0.0.0.0"]) {
      expect(isLocalOrPrivateHost(h), h).toBe(true);
    }
    for (const h of ["flick.example", "8.8.8.8", "172.32.0.1", "api-onyx.flick.example"]) {
      expect(isLocalOrPrivateHost(h), h).toBe(false);
    }
  });
});

