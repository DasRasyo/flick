// Integration test against a local gnodev chain (skipped unless FLICK_IT=1).
//   FLICK_IT=1 npm run test:it
// Expects the chain at IT_RPC (default http://127.0.0.1:26657, chain id "dev")
// with the Flick realm at IT_REALM and the dev keybase (alice, bob, relayer,
// attester — attester registered in the realm). It never restarts the chain.

import { generateKeyPairSync, randomInt, sign } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BotCore } from "../src/bot/core.js";
import { BotStore, type Intent } from "../src/bot/store.js";
import { FateScan, RpcChainEvents } from "../src/chain/events.js";
import { defaultExec, GnokeyClient, parseGnokeyOutput } from "../src/chain/gnokey.js";
import { RealmReader } from "../src/chain/realm.js";
import { balanceUgnot, RpcClient } from "../src/chain/rpc.js";
import { realmAddress } from "../src/chain/address.js";
import { FundsMonitor } from "../src/health.js";
import { buildApp } from "../src/http/app.js";
import { Keeper } from "../src/keeper.js";
import { Relayer } from "../src/relayer.js";
import { BindTokens } from "../src/util/bindtoken.js";
import { claimMessage } from "../src/util/claim.js";

const RUN = process.env.FLICK_IT === "1";
const RPC = process.env.IT_RPC ?? "http://127.0.0.1:26657";
const CHAIN_ID = process.env.IT_CHAIN_ID ?? "dev";
const REALM = process.env.IT_REALM ?? "gno.land/r/test/flick";
const KEYS = process.env.IT_GNOKEY_HOME ?? path.resolve(import.meta.dirname, "../../.devkeys");
const PASSWORD = process.env.IT_GNOKEY_PASSWORD ?? "devpassword";
const GNOKEY = process.env.GNOKEY_PATH ?? path.join(os.homedir(), "go/bin/gnokey");

const rpc = new RpcClient(RPC);
const chain = new RealmReader(rpc, REALM);
const tx = new GnokeyClient(
  {
    gnokeyPath: GNOKEY,
    home: KEYS,
    password: PASSWORD,
    chainId: CHAIN_ID,
    remote: RPC,
    realmPath: REALM,
    keys: { relayer: "relayer", attester: "attester" },
    gasPrice: { amount: 1n, gas: 1000n },
    gasMultiplier: 1.25,
    simulateGasCap: 50_000_000,
    timeoutMs: 60_000,
    maxGasPrice: { amount: 15n, gas: 1000n },
  },
  rpc,
);
const events = new RpcChainEvents(rpc, REALM);

/** Runs a user transaction (alice) directly with gnokey, as Adena would. */
async function userCall(key: string, func: string, args: string[], send: string): Promise<string | null> {
  const a = ["maketx", "call", "-pkgpath", REALM, "-func", func];
  for (const x of args) a.push("-args", x);
  a.push("-send", send, "-gas-wanted", "30000000", "-gas-fee", "30000ugnot", "-broadcast", "-chainid", CHAIN_ID, "-remote", RPC);
  a.push("-home", KEYS, "-insecure-password-stdin", key);
  const r = await defaultExec(GNOKEY, a, PASSWORD + "\n", 60_000);
  const p = parseGnokeyOutput(r.stdout + "\n" + r.stderr);
  if (r.code !== 0 || !p.ok) throw new Error(`${func} failed: ${p.error}`);
  return p.returned;
}

async function balance(addr: string): Promise<bigint> {
  const r = await rpc.abciQuery(`bank/balances/${addr}`, "");
  const s = JSON.parse(r.data!.toString("utf8")) as string;
  const m = /(\d+)ugnot/.exec(s);
  return m ? BigInt(m[1]!) : 0n;
}

describe.runIf(RUN)("integration (local gnodev)", () => {
  let app: FastifyInstance;
  let store: BotStore;
  let core: BotCore;
  let alice: string;
  let bob: string;
  let minFee: number;

  beforeAll(async () => {
    await rpc.useProviders(CHAIN_ID, [RPC]);
    const list = await defaultExec(GNOKEY, ["list", "-home", KEYS], "", 10_000);
    const addrOf = (name: string) => new RegExp(`\\d+\\. ${name} \\(local\\) - addr: (g1[0-9a-z]+)`).exec(list.stdout)![1]!;
    alice = addrOf("alice");
    bob = addrOf("bob");
    store = new BotStore(":memory:");
    core = new BotCore(store, chain, tx, new BindTokens("i".repeat(40), 600), {
      chainId: CHAIN_ID, webUrl: "http://localhost:5173",
      intentTtlSec: 900,
      bindTokenTtlSec: 600,
      events,
    });
    app = await buildApp({
      chainId: CHAIN_ID,
      realmPath: REALM,
      webOrigin: "http://localhost:5173",
      trustProxyHops: 0,
      rpcProxyEnabled: true,
      chain,
      tx,
      rpc,
      relayer: new Relayer(chain, tx, CHAIN_ID, REALM),
      core,
      funds: new FundsMonitor(tx, (a) => balanceUgnot(rpc, a), 0n),
    });
    minFee = (await chain.config({ fresh: true })).minFee;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    store?.close();
  });

  it("health reports the chain, relayer and a registered attester", async () => {
    const r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(200);
    const h = r.json();
    expect(h).toMatchObject({ ok: true, chainId: CHAIN_ID, realm: REALM });
    expect(h.relayer).toMatch(/^g1/);
    expect(await chain.isAttester(h.attester)).toBe(true);
    expect(h.relayerBalance).toBeGreaterThan(0);
    expect(h.attesterBalance).toBeGreaterThan(0);
  });

  it("the derived realm address holds exactly the open envelopes (amount + fee)", async () => {
    const addr = realmAddress(REALM);
    let owed = 0n;
    for (let after = 0; ; ) {
      const page = await chain.openEnvelopes(after, 50);
      for (const e of page) owed += BigInt(e.amount) + BigInt(e.fee);
      if (page.length < 50) break;
      after = page[page.length - 1]!.id;
    }
    expect(await balanceUgnot(rpc, addr)).toBe(owed);
  });

  it("relays a link claim signed in the browser's place", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("hex");
    const amount = 300_000;
    const ret = await userCall("alice", "CreateLink", [pub, String(minFee), "0", "integration"], `${amount + minFee}ugnot`);
    const id = Number(/^\((\d+) int64\)$/.exec(ret ?? "")?.[1]);
    expect(id).toBeGreaterThan(0);
    const env = await chain.envelopeOf(id);
    expect(env).toMatchObject({ id, kind: "link", key: pub, amount, fee: minFee });

    // The realm's own message must equal ours.
    const raw = await rpc.qeval(REALM, `ClaimMessage(${id}, "${pub}", "${bob}")`);
    expect(raw).toBe(`("${claimMessage(CHAIN_ID, REALM, id, pub, bob)}" string)`);

    const before = await balance(bob);
    const wrong = sign(null, Buffer.from(claimMessage(CHAIN_ID, REALM, id, pub, alice)), privateKey).toString("hex");
    const bad = await app.inject({ method: "POST", url: "/relay/claim", payload: { id, to: bob, sig: wrong } });
    expect(bad.statusCode).toBe(400);

    const sig = sign(null, Buffer.from(claimMessage(CHAIN_ID, REALM, id, pub, bob)), privateKey).toString("hex");
    const r = await app.inject({ method: "POST", url: "/relay/claim", payload: { id, to: bob, sig } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ txHash: expect.any(String), height: expect.any(Number) });
    const receipt = await app.inject({ method: "POST", url: "/api/rpc", payload: {
      id: 7, method: "tx", params: { hash: r.json().txHash },
    } });
    expect(receipt.statusCode, receipt.body).toBe(200);
    expect(receipt.json().result.tx_result.ResponseBase.Events).toContainEqual(
      expect.objectContaining({ pkg_path: REALM, type: "Claimed" }));
    expect(await balance(bob)).toBe(before + BigInt(amount));
    expect(await chain.envelopeOf(id)).toBeNull();

    const again = await app.inject({ method: "POST", url: "/relay/claim", payload: { id, to: bob, sig } });
    expect(again.statusCode).toBe(404);
  }, 120_000);

  it("refuses the realm address as a claim recipient without simulating", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("hex");
    const ret = await userCall("alice", "CreateLink", [pub, String(minFee), "0", "self"], `${200_000 + minFee}ugnot`);
    const id = Number(/^\((\d+) int64\)$/.exec(ret ?? "")?.[1]);
    const self = realmAddress(REALM);
    const sig = sign(null, Buffer.from(claimMessage(CHAIN_ID, REALM, id, pub, self)), privateKey).toString("hex");
    const r = await app.inject({ method: "POST", url: "/relay/claim", payload: { id, to: self, sig } });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe("bad_address");
    // Clean up: claim it to bob.
    const ok = sign(null, Buffer.from(claimMessage(CHAIN_ID, REALM, id, pub, bob)), privateKey).toString("hex");
    expect((await app.inject({ method: "POST", url: "/relay/claim", payload: { id, to: bob, sig: ok } })).statusCode).toBe(200);
  }, 120_000);

  it("bot flow: intent → sender registered → SendToHandle → announce → bind link → Bind delivers", async () => {
    const userId = String(randomInt(1, 2 ** 47)) + String(randomInt(100000, 999999));
    const handle = `discord:${userId}`;
    const announced: Intent[] = [];
    core.registerAnnouncer("discord", { announce: async (i) => void announced.push(i) });

    const c = await core.createIntent({
      platform: "discord",
      guildId: "1",
      channelId: "2",
      sender: { id: "11", name: "Sender" },
      recipient: { id: userId, name: "Recipient" },
      amountText: "0.4 GNOT",
      memo: "integration",
    });
    if (!c.ok) throw new Error(c.error);
    const id = c.intent.id;

    const view = await app.inject({ method: "GET", url: `/api/intent/${id}` });
    expect(view.json()).toMatchObject({ recipientHandle: handle, amount: 400_000, recipientBound: false, status: "pending" });
    const setSender = await app.inject({ method: "POST", url: `/api/intent/${id}/sender`, payload: { address: alice } });
    expect(setSender.statusCode).toBe(200);

    // What the confirm page asks Adena to sign.
    await userCall("alice", "SendToHandle", [handle, String(minFee), "0", id, "integration"], `${400_000 + minFee}ugnot`);

    await core.pollOnce();
    const saved = store.getIntent(id)!;
    expect(saved.status).toBe("confirmed");
    expect(saved.direct).toBe(false);
    expect(saved.envelopeId).toBeGreaterThan(0);
    expect(announced.map((i) => i.id)).toEqual([id]);

    const claim = await core.claimButton("discord", id, userId);
    expect(claim.kind).toBe("bind");
    if (claim.kind !== "bind") return;
    expect(claim.pending).toMatchObject({ count: 1, total: 400_000 });
    expect(claim.url).toContain("/link#t=");
    const token = new URLSearchParams(new URL(claim.url).hash.slice(1)).get("t")!;

    const before = await balance(bob);
    const link = await app.inject({ method: "POST", url: "/api/link", payload: { token, address: bob } });
    expect(link.statusCode, link.body).toBe(200);
    expect(link.json()).toMatchObject({ txHash: expect.any(String), delivered: 1, deliveredAmount: 400_000, remaining: 0 });
    expect(await balance(bob)).toBe(before + 400_000n);
    expect(await chain.addressOf(handle)).toBe(bob);
    expect(await chain.bindingOf(handle)).toMatchObject({ address: bob, probation: true });

    // Reusing the token for the address it already receives at (a lost-answer retry): success, nothing sent.
    const reuse = await app.inject({ method: "POST", url: "/api/link", payload: { token, address: bob } });
    expect(reuse.statusCode).toBe(200);
    expect(reuse.json()).toMatchObject({ alreadyLinked: true, txHash: "" });
    const other = await app.inject({ method: "POST", url: "/api/link", payload: { token, address: alice } });
    expect(other.statusCode).toBe(409);
    expect(other.json().code).toBe("already_bound");

    // Now bound: a Claim press reports nothing waiting.
    expect((await core.claimButton("discord", id, userId)).kind).toBe("nothing_waiting");

    // A second send to the now-bound (probation) handle is delivered directly
    // or waits; a Claim press then delivers it with ClaimPending (batch 5).
    await userCall("alice", "SendToHandle", [handle, String(minFee), "0", "", "second"], `${300_000 + minFee}ugnot`);
    const p = await chain.pendingOf(handle);
    if (p.count > 0) {
      const o = await core.claimFor("discord", userId);
      expect(["delivering", "capped", "busy"]).toContain(o.kind);
    }
    const announcedBefore = announced.length;
    expect(announcedBefore).toBeGreaterThan(0);
  }, 180_000);

  it("announced envelopes: fate tracking edits once the envelope is gone (cancelled)", async () => {
    const userId = String(randomInt(1, 2 ** 47)) + String(randomInt(100000, 999999));
    const handle = `discord:${userId}`;
    const edits: string[] = [];
    core.registerAnnouncer("discord", {
      announce: async () => "m1",
      updateAnnouncement: async (_i, fate) => void edits.push(fate),
    });
    const c = await core.createIntent({
      platform: "discord", guildId: "1", channelId: "2",
      sender: { id: "11", name: "Sender" }, recipient: { id: userId, name: "R" }, amountText: "0.2",
    });
    if (!c.ok) throw new Error(c.error);
    await core.setSender(c.intent.id, { address: alice });
    await userCall("alice", "SendToHandle", [handle, String(minFee), "0", c.intent.id, ""], `${200_000 + minFee}ugnot`);
    await core.pollOnce();
    expect(store.getIntent(c.intent.id)).toMatchObject({ status: "confirmed", fate: "open", announceMsgId: "m1" });
    expect(store.getIntent(c.intent.id)!.fateScanned).toBeGreaterThan(0);
    // The sender cancels it; the fate comes from the chain's Cancelled event.
    await userCall("alice", "Cancel", [String(store.getIntent(c.intent.id)!.envelopeId)], "");
    await core.trackAnnounced();
    await core.trackAnnounced(); // (a second pass only if the first saw no event yet)
    expect(edits).toEqual(["cancelled"]);
    expect(store.getIntent(c.intent.id)).toMatchObject({ fate: "cancelled", fateEdited: true });
  }, 180_000);

  it("announced envelopes: a recipient who links gets 'claimed' from the Claimed event", async () => {
    const userId = String(randomInt(1, 2 ** 47)) + String(randomInt(100000, 999999));
    const handle = `discord:${userId}`;
    const edits: string[] = [];
    core.registerAnnouncer("discord", {
      announce: async () => "m2",
      updateAnnouncement: async (_i, fate) => void edits.push(fate),
    });
    const c = await core.createIntent({
      platform: "discord", guildId: "1", channelId: "2",
      sender: { id: "11", name: "Sender" }, recipient: { id: userId, name: "R" }, amountText: "0.2",
    });
    if (!c.ok) throw new Error(c.error);
    await core.setSender(c.intent.id, { address: alice });
    await userCall("alice", "SendToHandle", [handle, String(minFee), "0", c.intent.id, ""], `${200_000 + minFee}ugnot`);
    await core.pollOnce();
    const envId = store.getIntent(c.intent.id)!.envelopeId!;
    const claim = await core.claimButton("discord", c.intent.id, userId);
    if (claim.kind !== "bind") throw new Error(`expected a bind link, got ${claim.kind}`);
    expect(new URL(claim.url).hash).toMatch(/&p=discord$/);
    const token = new URLSearchParams(new URL(claim.url).hash.slice(1)).get("t")!;
    const link = await app.inject({ method: "POST", url: "/api/link", payload: { token, address: bob } });
    expect(link.statusCode, link.body).toBe(200);
    await core.trackAnnounced();
    await core.trackAnnounced();
    expect(edits).toEqual(["claimed"]);

    // The scanner on its own, straight from block_results.
    const h = await events.latestHeight();
    const r = await new FateScan(events, 500).find(envId, Math.max(0, h - 30), h);
    expect(r).toMatchObject({ kind: "found", fate: "claimed" });
  }, 180_000);

  it("a realm refusal is 409 claim_rejected with a friendly message (no raw gnokey text)", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("hex");
    const ret = await userCall("alice", "CreateLink", [pub, String(minFee), "0", "race"], `${200_000 + minFee}ugnot`);
    const id = Number(/^\((\d+) int64\)$/.exec(ret ?? "")?.[1]);
    const sig = sign(null, Buffer.from(claimMessage(CHAIN_ID, REALM, id, pub, bob)), privateKey).toString("hex");
    // A relayer that still sees the envelope although it is gone on chain (stale read).
    const stale = await chain.envelopeOf(id);
    await userCall("alice", "Cancel", [String(id)], "");
    const staleChain = Object.create(chain) as typeof chain;
    staleChain.envelopeOf = async () => stale;
    const relayer = new Relayer(staleChain, tx, CHAIN_ID, REALM);
    const err = await relayer.claim({ id, to: bob, sig }).catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: "claim_rejected", message: "This link was already claimed, cancelled or refunded." });
    expect(err.message).not.toMatch(/http|127\.0\.0\.1|gnokey|panic/i);
  }, 180_000);

  it("reports the committed ids for payouts left after Bind", async () => {
    const handle = "telegram:" + randomInt(1, 2 ** 47);
    for (let i = 1; i <= 6; i++) {
      await userCall("alice", "SendToHandle", [handle, String(minFee), "0", "", ""], `${i * 100_000 + minFee}ugnot`);
    }
    await tx.send("attester", "Bind", [handle, bob]);
    const pending = await chain.pendingOf(handle);
    expect(pending).toMatchObject({ count: 1, total: 600_000 });
    const before = await balance(bob);
    const receipt = await tx.send("relayer", "ClaimPending", [handle, "5"]);
    expect(receipt.claimedIds).toEqual(pending.ids);
    expect(await balance(bob)).toBe(before + 600_000n);
  }, 180_000);

  it("keeper pass runs cleanly next to everything else", async () => {
    const stats = await new Keeper(chain, tx).runOnce();
    expect(stats.errors).toBe(0);
    expect(stats.scanned).toBeGreaterThanOrEqual(0);
  }, 300_000);

  it("RPC proxy reads the realm", async () => {
    const data = Buffer.from(`${REALM}.Stats()`).toString("base64");
    const r = await app.inject({ method: "POST", url: "/api/rpc", payload: { jsonrpc: "2.0", id: 3, method: "abci_query", params: { path: "vm/qeval", data } } });
    expect(r.statusCode).toBe(200);
    const b64 = r.json().result.response.ResponseBase.Data as string;
    expect(Buffer.from(b64, "base64").toString()).toContain("envelopes");
  });
});
