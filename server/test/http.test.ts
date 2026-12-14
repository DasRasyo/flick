import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { RpcClient, type FetchLike } from "../src/chain/rpc.js";
import { buildApp, checkProxyQuery, trustHops } from "../src/http/app.js";
import { FundsMonitor } from "../src/health.js";
import { Relayer } from "../src/relayer.js";
import { claimMessage } from "../src/util/claim.js";
import { ADDR_ALICE, ADDR_ATTESTER, ADDR_BOB, ADDR_RELAYER, envelope } from "./fakes.js";
import { alice, bob, makeCore } from "./helpers.js";

const REALM = "gno.land/r/test/flick";
const ORIGIN = "https://flick.example";

let app: FastifyInstance;
let env: ReturnType<typeof makeCore>;
let forwarded: unknown[];

async function setup(limits?: Record<string, number>, extra: Partial<Parameters<typeof buildApp>[0]> = {}) {
  env = makeCore();
  forwarded = [];
  const fakeFetch: FetchLike = async (_url, init) => {
    forwarded.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 99, result: { response: { ResponseBase: { Data: "KHRydWUgYm9vbCk=" } } } }) };
  };
  app = await buildApp({
    chainId: "dev",
    realmPath: REALM,
    webOrigin: ORIGIN,
    trustProxyHops: 0,
    rpcProxyEnabled: true,
    chain: env.chain,
    tx: env.tx,
    rpc: new RpcClient("http://rpc", fakeFetch),
    relayer: new Relayer(env.chain, env.tx, "dev", REALM),
    core: env.core,
    limits,
    now: () => env.clock.t,
    ...extra,
  });
}
afterEach(async () => {
  await app?.close();
  env?.store.close();
});

describe("HTTP API", () => {
  it("looks up confirmed results locally with chain and realm context", async () => {
    await setup(undefined, { history: { get: id => id === "2" ? { height: 39, fate: "cancelled" } : null } });
    const res = await app.inject({ method: "GET", url: "/api/settlement/2" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({ id: "2", chainId: "dev", realm: REALM, settlement: { height: 39, fate: "cancelled" } });
    expect((await app.inject({ method: "GET", url: "/api/settlement/3" })).json().settlement).toBeNull();
    expect((await app.inject({ method: "GET", url: "/api/settlement/bad" })).statusCode).toBe(400);
    expect(forwarded).toHaveLength(0);
  });

  it("quotes an unsigned cancellation and refuses unsupported calls", async () => {
    const rpc = new RpcClient("http://fixture", async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      const result = method === "status" ? { node_info: { network: "dev" } } :
        { response: { ResponseBase: { Data: Buffer.from('{"gas":"1000","price":"1ugnot"}').toString("base64") },
          Value: params.path === ".app/simulate" ? "CkMaQQoWL3RtLlN0b3JhZ2VVbmxvY2tFdmVudBInCPUoEgsyNjE5MDB1Z25vdBoVZ25vLmxhbmQvci90ZXN0L2ZsaWNrGMihtgk=" : "" } };
      return { ok: true, status: 200, json: async () => ({ result }) };
    });
    await setup(undefined, { rpc });
    const payload = { caller: ADDR_ALICE, func: "Cancel", args: ["2"], send: "0" };
    const res = await app.inject({ method: "POST", url: "/api/estimate", payload });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toMatchObject({ realm: REALM, chainId: "dev", fee: "10870", refund: "261900", deposit: "0" });
    const bad = await app.inject({ method: "POST", url: "/api/estimate", payload: { ...payload, func: "Bind" } });
    expect(bad.statusCode).toBe(400);
  });

  it("GET /api/health answers 503 quickly when the chain hangs", async () => {
    await setup();
    env.chain.config = () => new Promise(() => {}); // never answers
    const t0 = Date.now();
    const r = await app.inject({ method: "GET", url: "/api/health" });
    expect(Date.now() - t0).toBeLessThan(6_000);
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ ok: false, chain: false });
  }, 10_000);

  it("GET /api/health", async () => {
    await setup();
    const r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, chainId: "dev", realm: REALM, chain: true, relayer: ADDR_RELAYER, attester: ADDR_ATTESTER, gasPriceHigh: false });
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["content-security-policy"]).toContain("default-src 'none'");
    env.chain.failing = true;
    env.clock.t += 10_000; // the chain probe is cached for 10 s
    const down = await app.inject({ method: "GET", url: "/api/health" });
    expect(down.statusCode).toBe(503);
    expect(down.json()).toMatchObject({ ok: false, chain: false });
  });

  it("health with the chain unreachable: chain:false, balances unknown (not 'low')", async () => {
    await setup();
    const funds = new FundsMonitor(env.tx, async () => {
      throw new Error("rpc unreachable");
    }, 500_000n, 0);
    await app.close();
    env.store.close();
    await setup(undefined, { funds });
    env.chain.failing = true;
    const r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ ok: false, chain: false, lowGas: [], balanceUnknown: ["relayer", "attester"], relayerBalance: null });
  });

  it("health fails (503, db:false) while the database rejects writes (disk full)", async () => {
    let writable = true;
    await setup(undefined, { dbWritable: () => writable });
    let r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, db: true });
    writable = false;
    env.clock.t += 10_000; // probed at most every 10 s
    r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ ok: false, db: false });
  });

  it("health probes the chain at most every 10 s", async () => {
    await setup();
    let probes = 0;
    const orig = env.chain.config.bind(env.chain);
    env.chain.config = async () => {
      probes++;
      return orig();
    };
    for (let i = 0; i < 5; i++) expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
    expect(probes).toBe(1);
    env.chain.failing = true;
    expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200); // cached
    env.clock.t += 10_000;
    expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(503);
    expect(probes).toBe(2);
  });

  it("health fails (503) while the chain gas price is above the maximum", async () => {
    await setup();
    env.tx.priceTooHigh = true;
    const r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ ok: false, gasPriceHigh: true });
  });

  it("a missing key counts as low, an unreadable balance as unknown (both unhealthy); the attester only when the server binds", async () => {
    const balances: Record<string, bigint> = { [ADDR_RELAYER]: 2_000_000n };
    await setup();
    const tx = env.tx;
    const mk = (requireAttester: boolean) =>
      new FundsMonitor(tx, async (a) => {
        const b = balances[a];
        if (b === undefined) throw new Error("unknown");
        return b;
      }, 500_000n, 0, Date.now, requireAttester);
    await app.close();
    env.store.close();
    await setup(undefined, { funds: mk(true) });
    let r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ ok: false, attesterBalance: null, lowGas: [], balanceUnknown: ["attester"] });
    await app.close();
    env.store.close();
    await setup(undefined, { funds: mk(false) });
    r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, lowGas: [] });
    // No relayer key in the keybase at all.
    env.tx.address = async (role) => (role === "relayer" ? null : ADDR_ATTESTER);
    await app.close();
    env.store.close();
    const tx2 = env.tx;
    await setup(undefined, {
      funds: new FundsMonitor(tx2, async () => 9_000_000n, 500_000n, 0, Date.now, false),
    });
    r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ ok: false, relayer: null, relayerBalance: null, lowGas: ["relayer"] });
  });

  it("GET /api/health reports gas balances and fails (503) when one is low", async () => {
    let lookups = 0;
    const balances: Record<string, bigint> = { [ADDR_RELAYER]: 2_000_000n, [ADDR_ATTESTER]: 900_000n };
    await setup(undefined, {});
    const funds = new FundsMonitor(env.tx, async (a) => {
      lookups++;
      return balances[a] ?? 0n;
    }, 500_000n, 0);
    await app.close();
    env.store.close();
    await setup(undefined, { funds });
    const r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      ok: true, chainId: "dev", realm: REALM, relayer: ADDR_RELAYER, attester: ADDR_ATTESTER,
      chain: true, relayerBalance: 2_000_000, attesterBalance: 900_000, minGasBalance: 500_000, lowGas: [], balanceUnknown: [], gasPriceHigh: false,
    });
    expect(lookups).toBe(2);
    balances[ADDR_RELAYER] = 10n;
    const low = await app.inject({ method: "GET", url: "/api/health" });
    expect(low.statusCode).toBe(503);
    expect(low.json()).toMatchObject({ ok: false, relayerBalance: 10, lowGas: ["relayer"] });
  });

  it("health caches balances and never runs gnokey per call", async () => {
    let lookups = 0;
    await setup();
    const funds = new FundsMonitor(env.tx, async () => {
      lookups++;
      return 10_000_000n;
    }, 500_000n);
    await app.close();
    env.store.close();
    await setup(undefined, { funds });
    for (let i = 0; i < 5; i++) await app.inject({ method: "GET", url: "/api/health" });
    expect(lookups).toBe(2); // one per key, cached for 10 s
  });

  it("rate limits per client IP behind TRUST_PROXY_HOPS proxies", async () => {
    await setup({ claim: 1 }, { trustProxyHops: 1 });
    const hit = (xff: string) => app.inject({ method: "POST", url: "/relay/claim", payload: {}, headers: { "x-forwarded-for": xff } });
    expect((await hit("1.1.1.1")).statusCode).toBe(400);
    expect((await hit("1.1.1.1")).statusCode).toBe(429);
    expect((await hit("2.2.2.2")).statusCode).toBe(400); // another client
    // A spoofed extra hop does not help: only the hop added by our proxy counts.
    expect((await hit("9.9.9.9, 1.1.1.1")).statusCode).toBe(429);
    await app.close();
    env.store.close();
    await setup({ claim: 1 }, { trustProxyHops: 0 });
    expect((await hit("1.1.1.1")).statusCode).toBe(400);
    expect((await hit("2.2.2.2")).statusCode).toBe(429); // header ignored without trusted proxies
  });

  it("trustHops", () => {
    expect(trustHops(0)).toBe(false);
    const f = trustHops(2) as (a: string, h: number) => boolean;
    expect([f("x", 0), f("x", 1), f("x", 2)]).toEqual([true, true, false]);
  });

  it("CORS only for the configured web origin", async () => {
    await setup();
    const good = await app.inject({ method: "OPTIONS", url: "/relay/claim", headers: { origin: ORIGIN, "access-control-request-method": "POST" } });
    expect(good.headers["access-control-allow-origin"]).toBe(ORIGIN);
    const bad = await app.inject({ method: "GET", url: "/api/health", headers: { origin: "https://evil.example" } });
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("POST /relay/claim end to end over fakes", async () => {
    await setup();
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("hex");
    env.chain.envelopes.set(3, envelope({ id: 3, key: pub }));
    const sig = sign(null, Buffer.from(claimMessage("dev", REALM, 3, pub, ADDR_BOB)), privateKey).toString("hex");
    const r = await app.inject({ method: "POST", url: "/relay/claim", payload: { id: 3, to: ADDR_BOB, sig } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ txHash: expect.stringMatching(/^HASH/), height: expect.any(Number) });
    const bad = await app.inject({ method: "POST", url: "/relay/claim", payload: { id: 3, to: ADDR_BOB, sig: "00".repeat(64) } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: expect.any(String), code: "bad_signature" });
  });

  it("claim_rejected carries a machine-readable reason", async () => {
    await setup();
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("hex");
    env.chain.envelopes.set(3, envelope({ id: 3, key: pub }));
    const sig = sign(null, Buffer.from(claimMessage("dev", REALM, 3, pub, ADDR_BOB)), privateKey).toString("hex");
    env.tx.simulateError = () => "recipient cannot be this realm";
    const r = await app.inject({ method: "POST", url: "/relay/claim", payload: { id: 3, to: ADDR_BOB, sig } });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: expect.any(String), code: "claim_rejected", reason: "bad_recipient" });
  });

  it("rejects malformed JSON and oversized bodies with JSON errors", async () => {
    await setup();
    const r = await app.inject({ method: "POST", url: "/relay/claim", headers: { "content-type": "application/json" }, payload: "{nope" });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBeTruthy();
    const big = await app.inject({ method: "POST", url: "/relay/claim", payload: { id: 1, to: "x".repeat(20_000), sig: "" } });
    expect(big.statusCode).toBe(413);
  });

  it("maps chain outages to 503", async () => {
    await setup();
    env.chain.failing = true;
    const r = await app.inject({ method: "POST", url: "/relay/claim", payload: { id: 3, to: ADDR_BOB, sig: "ab".repeat(64) } });
    expect(r.statusCode).toBe(503); // the fake chain's error text is not leaked
    expect(r.json()).toEqual({ error: "The chain is not reachable right now. Please try again.", code: "chain_unavailable" });
  });

  it("rate-limits per IP", async () => {
    await setup({ claim: 2 });
    const hit = () => app.inject({ method: "POST", url: "/relay/claim", payload: {} });
    expect((await hit()).statusCode).toBe(400);
    expect((await hit()).statusCode).toBe(400);
    const r = await hit();
    expect(r.statusCode).toBe(429);
    expect(r.json().code).toBe("rate_limited");
  });

  it("limits /api/link to ten attempts per client IP by default", async () => {
    await setup();
    const attempt = (remoteAddress: string) =>
      app.inject({ method: "POST", url: "/api/link", remoteAddress, payload: {} });
    // Invalid requests count too, without sending any transaction.
    for (let i = 0; i < 10; i++) expect((await attempt("192.0.2.1")).statusCode).toBe(400);
    const limited = await attempt("192.0.2.1");
    expect(limited.statusCode).toBe(429);
    expect(limited.json().code).toBe("rate_limited");
    expect((await attempt("192.0.2.2")).statusCode).toBe(400);
  });

  it("GET /api/intent/:id and POST /api/link", async () => {
    await setup();
    const c = await env.core.createIntent({ platform: "telegram", guildId: null, channelId: "-100", sender: alice, recipient: bob, amountText: "0.25 GNOT" });
    if (!c.ok) throw new Error(c.error);
    const r = await app.inject({ method: "GET", url: `/api/intent/${c.intent.id}` });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.json()).toMatchObject({ id: c.intent.id, recipientHandle: "telegram:222", amount: 250_000, recipientBound: false, status: "pending" });
    expect((await app.inject({ method: "GET", url: "/api/intent/zzz" })).statusCode).toBe(404);

    const sender = (address: string) => app.inject({ method: "POST", url: `/api/intent/${c.intent.id}/sender`, payload: { address } });
    expect((await sender(ADDR_RELAYER)).json()).toEqual({ ok: true });
    expect((await sender("g1nope")).statusCode).toBe(400);
    const conflict = await sender(ADDR_BOB);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe("sender_set");

    const { token } = env.tokens!.issue("telegram:222", Math.floor(env.clock.t / 1000));
    const l = await app.inject({ method: "POST", url: "/api/link", payload: { token, address: ADDR_BOB } });
    expect(l.statusCode).toBe(200);
    expect(l.json()).toMatchObject({ txHash: expect.any(String), delivered: 0 });
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    // A retry for the address it already receives at (first answer lost): success.
    const again = await app.inject({ method: "POST", url: "/api/link", payload: { token, address: ADDR_BOB } });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ alreadyLinked: true, txHash: "", delivered: 0 });
    const other = await app.inject({ method: "POST", url: "/api/link", payload: { token, address: ADDR_ALICE } });
    expect(other.statusCode).toBe(409);
    expect(other.json().code).toBe("already_bound");
  });

  it("RPC proxy forwards only realm reads", async () => {
    await setup();
    const q = (path: string, data: string) =>
      app.inject({ method: "POST", url: "/api/rpc", payload: { jsonrpc: "2.0", id: 7, method: "abci_query", params: { path, data: Buffer.from(data).toString("base64") } } });
    const ok = await q("vm/qeval", `${REALM}.Config()`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().id).toBe(7);
    expect(forwarded).toHaveLength(1);
    expect((await q("vm/qrender", `${REALM}:`)).statusCode).toBe(200);
    expect((await q("vm/qeval", "gno.land/r/other.Foo()")).statusCode).toBe(403);
    expect((await q("vm/qeval", `${REALM}x.Foo()`)).statusCode).toBe(403);
    expect((await q("auth/accounts/g1x", "")).statusCode).toBe(400);
    expect((await q("bank/balances/g1x", `${REALM}.Config()`)).statusCode).toBe(400);
    const tx = await app.inject({ method: "POST", url: "/api/rpc", payload: { jsonrpc: "2.0", id: 1, method: "broadcast_tx_commit", params: { tx: "AA==" } } });
    expect(tx.statusCode).toBe(400);
    const get = await app.inject({ method: "GET", url: `/api/rpc?path=vm/qeval&data=${encodeURIComponent(Buffer.from(`${REALM}.Stats()`).toString("base64"))}` });
    expect(get.statusCode).toBe(200);
    expect(forwarded).toHaveLength(3);
  });

  it("only serves verified Flick events for a canonical transaction hash", async () => {
    const hash = Buffer.alloc(32, 1).toString("base64");
    const own = { pkg_path: REALM, type: "Paid" };
    const events = [own, { pkg_path: "other", type: "Other" }];
    const result = { height: "7", hash, tx: "raw", tx_result: { ResponseBase: { Error: null, Events: events } } };
    const rpc = new RpcClient("http://rpc", async () => ({ok:true, status:200, json: async () => ({result})}));
    await setup({}, {rpc});
    const ask = (params: Record<string, unknown>) => app.inject({
      method: "POST", url: "/api/rpc", payload: { id: 77, method: "tx", params },
    });
    expect((await ask({hash:"short"})).statusCode).toBe(400);
    expect((await ask({hash,extra:true})).statusCode).toBe(400);
    const response = await ask({hash});
    expect(response.json()).toEqual({jsonrpc:"2.0",id:77,result:{ hash, height:"7",
      tx_result:{ResponseBase:{Error:null,Events:[own],Data:null}} }});
    events.shift();
    expect((await ask({hash})).statusCode).toBe(404);
  });

  it("RPC proxy allows auth/gasprice (no data)", async () => {
    await setup();
    const r = await app.inject({ method: "POST", url: "/api/rpc", payload: { jsonrpc: "2.0", id: 2, method: "abci_query", params: { path: "auth/gasprice", data: "" } } });
    expect(r.statusCode).toBe(200);
    expect(forwarded.at(-1)).toMatchObject({ method: "abci_query", params: { path: "auth/gasprice", data: "" } });
    const g = await app.inject({ method: "GET", url: "/api/rpc?path=auth/gasprice" });
    expect(g.statusCode).toBe(200);
    const bad = await app.inject({ method: "POST", url: "/api/rpc", payload: { jsonrpc: "2.0", id: 2, method: "abci_query", params: { path: "auth/gasprice", data: "eA==" } } });
    expect(bad.statusCode).toBe(400);
  });

  it("checkProxyQuery refuses control characters", () => {
    expect(() => checkProxyQuery(REALM, "vm/qeval", Buffer.from(`${REALM}.A()\n`).toString("base64"))).toThrow();
  });
});
