import { afterEach, describe, expect, it } from "vitest";
import type { Intent } from "../src/bot/store.js";
import { BIND_PANIC_RETRIES, MAX_OPEN_INTENTS_PER_SENDER } from "../src/bot/core.js";
import { realmAddress } from "../src/chain/address.js";
import { ADDR_ALICE, ADDR_ATTESTER, ADDR_BOB, ADDR_RELAYER, envelope, flush, wireClaimPending } from "./fakes.js";
import { alice, bob, makeCore, WEB } from "./helpers.js";

let env: ReturnType<typeof makeCore>;
afterEach(() => env?.store.close());

async function newIntent(amountText = "5", memo = "thanks") {
  const r = await env.core.createIntent({
    platform: "discord",
    guildId: "g1",
    channelId: "c1",
    sender: alice,
    recipient: bob,
    amountText,
    memo,
  });
  if (!r.ok) throw new Error(r.error);
  return r;
}

describe("intents", () => {
  it("creates an intent with a random id and a confirm URL", async () => {
    env = makeCore();
    const r = await newIntent("5,5");
    expect(r.intent.id).toMatch(/^[0-9a-f]{32}$/);
    expect(r.intent.amount).toBe(5_500_000);
    expect(r.intent.status).toBe("pending");
    expect(r.confirmUrl).toBe(`${WEB}/confirm#i=${r.intent.id}`);
  });

  it("accepts a full 500 GNOT send at the default limit", async () => {
    env = makeCore();
    expect((await newIntent("500")).intent.amount).toBe(500_000_000);
  });

  it("refuses self, bots, bad amounts, long notes and a paused realm", async () => {
    env = makeCore();
    const base = { platform: "discord" as const, guildId: "g", channelId: "c", sender: alice, recipient: bob, amountText: "1" };
    expect(await env.core.createIntent({ ...base, recipient: alice })).toMatchObject({ ok: false, error: /yourself/ });
    expect(await env.core.createIntent({ ...base, recipient: { ...bob, isBot: true } })).toMatchObject({ ok: false });
    const amb = await env.core.createIntent({ ...base, amountText: "1,000" });
    expect(amb).toMatchObject({ ok: false, error: /Which amount/, choices: [{ label: "1 GNOT" }] });
    expect(JSON.stringify(amb)).not.toContain("1,000"); // never echoes the input
    expect(await env.core.createIntent({ ...base, amountText: "0.01" })).toMatchObject({ ok: false, error: /minimum/ });
    expect(await env.core.createIntent({ ...base, amountText: "500.000001" })).toMatchObject({ ok: false, error: /maximum/ });
    expect(await env.core.createIntent({ ...base, memo: "é".repeat(71) })).toMatchObject({ ok: false, error: /too long/ });
    env.chain.cfg.paused = true;
    expect(await env.core.createIntent(base)).toMatchObject({ ok: false, error: /paused/ });
  });

  it("caps unconfirmed sends per sender (before the per-minute rate limit)", async () => {
    env = makeCore();
    for (let i = 0; i < 5; i++) await newIntent();
    const r = await env.core.createIntent({ platform: "discord", guildId: "g", channelId: "c", sender: alice, recipient: bob, amountText: "1" });
    expect(r).toMatchObject({ ok: false, error: /already have 5 sends waiting/ });
  });

  it(`MAX_OPEN_INTENTS_PER_SENDER (${MAX_OPEN_INTENTS_PER_SENDER}): English text, per sender, and freed by confirm or TTL`, async () => {
    env = makeCore();
    expect(MAX_OPEN_INTENTS_PER_SENDER).toBe(5);
    const base = { platform: "discord" as const, guildId: "g", channelId: "c", sender: alice, recipient: bob, amountText: "1" };
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await newIntent()).intent.id);
    expect(await env.core.createIntent(base)).toEqual({
      ok: false,
      error: "You already have 5 sends waiting for your confirmation. Confirm them or let them expire first.",
    });
    // Another sender is not affected.
    expect(await env.core.createIntent({ ...base, sender: { id: "333", name: "Carol" } })).toMatchObject({ ok: true });
    // A non-pending intent no longer counts.
    env.store.setStatus(ids[0]!, "expired");
    expect(await env.core.createIntent(base)).toMatchObject({ ok: true });
    expect(await env.core.createIntent(base)).toMatchObject({ ok: false });
    // At the exact TTL: no longer counted.
    env.clock.t += 900_000;
    expect(await env.core.createIntent(base)).toMatchObject({ ok: true });
  });

  it("serves the confirm-page view with binding info", async () => {
    env = makeCore();
    const { intent } = await newIntent();
    let v = await env.core.intentView(intent.id);
    expect(v).toEqual({
      id: intent.id,
      platform: "discord",
      recipientHandle: "discord:222",
      recipientName: "Bob",
      senderName: "Alice",
      amount: 5_000_000,
      memo: "thanks",
      status: "pending",
      recipientBound: false,
      expiresAt: intent.createdAt + 900,
    });
    env.chain.bindings.set("discord:222", ADDR_BOB);
    v = await env.core.intentView(intent.id);
    expect(v.recipientBound).toBe(true);
    expect(v.recipientAddress).toBe(ADDR_BOB);
    await expect(env.core.intentView("nope")).rejects.toMatchObject({ status: 404 });
    await expect(env.core.intentView("0".repeat(32))).rejects.toMatchObject({ status: 404 });
  });

  it.each(["pending", "expired"] as const)("reaches a second page of %s intents created in the same second", async (state) => {
    env = makeCore();
    const { intent } = await newIntent();
    for (let i = 0; i < 500; i++) env.store.createIntent(intent, intent.createdAt);
    const all = env.store.listPending(501);
    const last = all[500]!;
    if (state === "expired") {
      env.clock.t += 901_000;
      for (const row of all) {
        env.store.setSenderAddress(row.id, ADDR_ALICE);
        env.store.setStatus(row.id, "expired");
      }
    } else {
      await env.core.setSender(last.id, { address: ADDR_ALICE });
    }
    env.chain.intents.set(`${ADDR_ALICE}/${last.id}`, {
      sender: ADDR_ALICE, handle: "discord:222", amount: intent.amount, envelope: 0, direct: true, at: intent.createdAt,
    });
    await env.core.pollOnce();
    env.clock.t += 60_000;
    await env.core.pollOnce();
    expect(env.store.getIntent(last.id)?.status).toBe("confirmed");
  });

  it("announces on a running adapter even when a stopped platform fills a page", async () => {
    env = makeCore();
    const { intent } = await newIntent();
    const record = { chainAmount: intent.amount, envelopeId: 0, direct: true, at: intent.createdAt };
    for (let i = 0; i < 100; i++) {
      const other = env.store.createIntent({ ...intent, platform: "telegram" }, intent.createdAt);
      env.store.markConfirmed(other.id, record);
    }
    env.store.markConfirmed(intent.id, { ...record, at: record.at + 1 });
    const ids: string[] = [];
    env.core.registerAnnouncer("discord", { announce: async (i) => void ids.push(i.id) });
    await env.core.announceConfirmed();
    expect(ids).toEqual([intent.id]);
    expect(env.store.listUnannounced(3)).toHaveLength(100);
  });

  it("preserves retries offline and ignores a stale disconnect after reconnection", async () => {
    env = makeCore();
    const { intent } = await newIntent();
    env.store.markConfirmed(intent.id, { chainAmount: intent.amount, envelopeId: 0, direct: true, at: intent.createdAt });
    const stale = env.core.registerAnnouncer("discord", { announce: async () => { throw Error("offline"); } });
    stale();
    await env.core.announceConfirmed();
    expect(env.store.getIntent(intent.id)?.announceAttempts).toBe(0);
    const ids: string[] = [];
    env.core.registerAnnouncer("discord", { announce: async i => void ids.push(i.id) });
    stale();
    await env.core.announceConfirmed();
    expect(ids).toEqual([intent.id]);
  });

  it("registers the sender address once", async () => {
    env = makeCore();
    const { intent } = await newIntent();
    await expect(env.core.setSender(intent.id, { address: "g1bad" })).rejects.toMatchObject({ status: 400 });
    await expect(env.core.setSender("0".repeat(32), { address: ADDR_ALICE })).rejects.toMatchObject({ status: 404 });
    await expect(env.core.setSender(intent.id, { address: ADDR_ALICE })).resolves.toEqual({ ok: true });
    await expect(env.core.setSender(intent.id, { address: ADDR_ALICE })).resolves.toEqual({ ok: true }); // idempotent
    await expect(env.core.setSender(intent.id, { address: ADDR_BOB })).rejects.toMatchObject({ status: 409, code: "sender_set" });
  });

  it("lifecycle: pending → (sender registered) → confirmed → announced once", async () => {
    env = makeCore();
    const announced: Intent[] = [];
    env.core.registerAnnouncer("discord", { announce: async (i) => void announced.push(i) });
    const { intent } = await newIntent();
    const rec = { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 4, direct: false, at: 1_800_000_010 };
    env.chain.intents.set(`${ADDR_ALICE}/${intent.id}`, rec);
    env.chain.envelopes.set(4, envelope({ id: 4, kind: "handle", key: "discord:222", amount: rec.amount }));
    await env.core.pollOnce();
    expect(env.store.getIntent(intent.id)!.status).toBe("pending"); // no sender registered yet: keep waiting
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    await env.core.pollOnce();
    await env.core.pollOnce();
    const saved = env.store.getIntent(intent.id)!;
    expect(saved).toMatchObject({ status: "confirmed", envelopeId: 4, direct: false, chainAmount: 5_000_000 });
    expect(saved.announcedAt).not.toBeNull();
    expect(announced).toHaveLength(1);
    expect(announced[0]!.id).toBe(intent.id);
  });

  it("waits for matching receipts and announces exactly once when the RPC catches up", async () => {
    env = makeCore();
    const { intent } = await newIntent();
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    const announced: Intent[] = [];
    env.core.registerAnnouncer("discord", { announce: async i => void announced.push(i) });
    const key = `${ADDR_ALICE}/${intent.id}`;
    const rec = { sender: ADDR_ALICE, handle: "discord:222", amount: intent.amount, envelope: 4, direct: false, at: 1 };
    const open = envelope({ id: 4, kind: "handle", key: rec.handle, amount: rec.amount });
    env.chain.envelopes.set(4, open);
    for (const patch of [{ sender: ADDR_BOB }, { direct: true }, { envelope: -1 }]) {
      env.chain.intents.set(key, { ...rec, ...patch });
      await env.core.pollOnce();
    }
    env.chain.intents.set(key, rec);
    for (const patch of [{ sender: ADDR_BOB }, { amount: 1 }, { key: "discord:333" }, { id: 9 }]) {
      env.chain.envelopes.set(4, { ...open, ...patch });
      await env.core.pollOnce();
    }
    expect(announced).toHaveLength(0);
    expect(env.store.getIntent(intent.id)?.status).toBe("pending");
    env.chain.envelopes.set(4, open);
    await env.core.pollOnce();
    await env.core.pollOnce();
    expect(announced).toHaveLength(1);
  });

  it("only looks up the intent under the registered sender", async () => {
    env = makeCore();
    const { intent } = await newIntent();
    env.chain.intents.set(`${ADDR_BOB}/${intent.id}`, { sender: ADDR_BOB, handle: "discord:222", amount: 5_000_000, envelope: 0, direct: true, at: 1 });
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    await env.core.pollOnce();
    expect(env.store.getIntent(intent.id)!.status).toBe("pending");
  });

  it("expires intents after 15 minutes", async () => {
    env = makeCore();
    const { intent } = await newIntent();
    env.clock.t += 899_000;
    await env.core.pollOnce();
    expect(env.store.getIntent(intent.id)!.status).toBe("pending");
    env.clock.t += 2_000;
    await env.core.pollOnce();
    expect(env.store.getIntent(intent.id)!.status).toBe("expired");
  });

  it.each([
    ["another handle", { handle: "discord:999" }, ["mismatch"]],
    ["another amount", { amount: 1_000_000 }, ["mismatch"]],
    // Not a wrong send: the confirm message is left alone.
    ["a vanished envelope (cancelled)", { envelope: 77, direct: false }, []],
  ])("never announces an intent with %s", async (_n, patch, closedStates) => {
    env = makeCore();
    const announced: Intent[] = [];
    const closed: string[] = [];
    env.core.registerAnnouncer("discord", {
      announce: async (i) => void announced.push(i),
      closeConfirm: async (_i, _ref, state) => void closed.push(state),
    });
    const { intent } = await newIntent();
    env.core.setConfirmRef(intent.id, "i:1:tok");
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    env.chain.intents.set(`${ADDR_ALICE}/${intent.id}`, {
      sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 0, direct: true, at: 1, ...patch,
    });
    await env.core.pollOnce();
    expect(env.store.getIntent(intent.id)!.status).toBe("mismatch");
    expect(announced).toHaveLength(0);
    await flush();
    expect(closed).toEqual(closedStates);
  });

  it("retries a failing announcement at most 3 times", async () => {
    env = makeCore();
    let tries = 0;
    env.core.registerAnnouncer("discord", {
      announce: async () => {
        tries++;
        throw new Error("no access");
      },
    });
    const { intent } = await newIntent();
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    env.chain.intents.set(`${ADDR_ALICE}/${intent.id}`, { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 0, direct: true, at: 1 });
    for (let i = 0; i < 5; i++) await env.core.pollOnce();
    expect(tries).toBe(3);
  });

  it("keeps polling when the chain is down", async () => {
    env = makeCore();
    await newIntent();
    env.chain.failing = true;
    await expect(env.core.pollOnce()).resolves.toBeUndefined();
  });
});

describe("claim buttons", () => {
  it("checks the presser, then gives a bind link to an unbound recipient", async () => {
    env = makeCore();
    const { intent } = await newIntent();
    expect(await env.core.claimButton("discord", intent.id, alice.id)).toEqual({ kind: "not_yours" });
    expect(await env.core.claimButton("telegram", intent.id, bob.id)).toEqual({ kind: "unknown" });
    env.chain.pending.set("discord:222", { count: 1, total: 5_000_000, ids: [4] });
    const o = await env.core.claimButton("discord", intent.id, bob.id);
    expect(o.kind).toBe("bind");
    if (o.kind !== "bind") return;
    expect(o.url.startsWith(`${WEB}/link#t=`)).toBe(true); // fragment: never sent to the web server
    const token = new URLSearchParams(new URL(o.url).hash.slice(1)).get("t")!;
    expect(env.tokens!.verify(token, Math.floor(env.clock.t / 1000))).toMatchObject({ ok: true, payload: { handle: "discord:222" } });
  });

  it("delivers when the recipient is already bound", async () => {
    env = makeCore();
    const { intent } = await newIntent();
    env.chain.bindings.set("discord:222", ADDR_BOB);
    env.chain.envelopes.set(4, envelope({ id: 4, kind: "handle", key: "discord:222", amount: 5_000_000 }));
    env.chain.pending.set("discord:222", { count: 1, total: 5_000_000, ids: [4] });
    env.tx.onSend = () => env.chain.pending.set("discord:222", { count: 0, total: 0, ids: [] });
    const o = await env.core.claimButton("discord", intent.id, bob.id);
    expect(o).toEqual({ kind: "delivering", amount: 5_000_000, probation: false });
    await flush();
    expect(env.tx.sends("ClaimPending").map((c) => [c.role, c.args])).toEqual([["relayer", ["discord:222", "5"]]]);
    // Pressing again right away does not spam transactions.
    env.chain.pending.set("discord:222", { count: 1, total: 1, ids: [5] });
    expect((await env.core.claimButton("discord", intent.id, bob.id)).kind).toBe("busy");
    env.chain.pending.set("discord:222", { count: 0, total: 0, ids: [] });
    expect((await env.core.claimButton("discord", intent.id, bob.id)).kind).toBe("nothing_waiting");
  });
});

describe("POST /api/link logic", () => {
  const nowSec = () => Math.floor(env.clock.t / 1000);

  it("binds with the attester key and reports deliveries", async () => {
    env = makeCore();
    env.tx.bindPayout = { count: 2, amount: 7_000_000 };
    const { token } = env.tokens!.issue("discord:222", nowSec());
    env.chain.pending.set("discord:222", { count: 2, total: 7_000_000, ids: [1, 2] });
    env.tx.onSend = (f) => {
      if (f === "Bind") env.chain.pending.set("discord:222", { count: 0, total: 0, ids: [] });
    };
    const r = await env.core.link({ token, address: ADDR_BOB });
    expect(r).toMatchObject({ delivered: 2, deliveredAmount: 7_000_000, remaining: 0 });
    expect(env.tx.sends().map((c) => [c.role, c.func, c.args])).toEqual([["attester", "Bind", ["discord:222", ADDR_BOB]]]);
  });

  it("delivers the rest before replying and reports remaining 0 (not capped)", async () => {
    env = makeCore();
    const { token } = env.tokens!.issue("discord:222", nowSec());
    env.tx.bindPayout = { count: 5, amount: 5_000_000 };
    for (let i = 1; i <= 7; i++) env.chain.envelopes.set(i, envelope({ id: i, kind: "handle", key: "discord:222", amount: 1_000_000 }));
    wireClaimPending(env.chain, env.tx);
    const prev = env.tx.onSend;
    env.tx.onSend = (f, a) => {
      prev(f, a);
      if (f === "Bind") for (let i = 1; i <= 5; i++) env.chain.envelopes.delete(i); // Bind pays 5
    };
    const r = await env.core.link({ token, address: ADDR_BOB });
    expect(r).toMatchObject({ delivered: 7, deliveredAmount: 7_000_000, remaining: 0, remainingCapped: false });
    expect(env.tx.sends().map((c) => c.func)).toEqual(["Bind", "ClaimPending"]);
  });

  it("counts the Bind receipt even if a new send replaces the paid item", async () => {
    env = makeCore();
    env.tx.bindPayout = { count: 1, amount: 1_000_000 };
    const { token } = env.tokens!.issue("discord:222", nowSec());
    env.chain.pending.set("discord:222", { count: 1, total: 1_000_000, ids: [1] });
    env.tx.onSend = () => env.chain.pending.set("discord:222", { count: 1, total: 4_000_000, ids: [2] });
    const r = await env.core.link({ token, address: ADDR_BOB });
    expect(r).toMatchObject({ delivered: 1, deliveredAmount: 1_000_000, remaining: 1 });
  });

  it("reports remainingCapped when the realm's daily cap holds the rest", async () => {
    env = makeCore();
    const { token } = env.tokens!.issue("discord:222", nowSec());
    env.tx.bindPayout = { count: 5, amount: 5_000_000 };
    for (let i = 1; i <= 7; i++) env.chain.envelopes.set(i, envelope({ id: i, kind: "handle", key: "discord:222", amount: 1_000_000 }));
    wireClaimPending(env.chain, env.tx);
    const prev = env.tx.onSend;
    env.tx.onSend = (f, a) => {
      prev(f, a);
      if (f === "Bind") for (let i = 1; i <= 5; i++) env.chain.envelopes.delete(i);
    };
    env.tx.simulateError = (f) => (f === "ClaimPending" ? "daily bind cap reached (per-binding or overall limit for recently linked handles); try again later" : null);
    const r = await env.core.link({ token, address: ADDR_BOB });
    expect(r).toMatchObject({ delivered: 5, deliveredAmount: 5_000_000, remaining: 2, remainingCapped: true });
  });

  it("replies without waiting forever: slow delivery → remaining, not capped", async () => {
    env = makeCore({ linkDeliveryWaitMs: 20 });
    const { token } = env.tokens!.issue("discord:222", nowSec());
    env.chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: "discord:222" }));
    const orig = env.tx.simulate.bind(env.tx);
    env.tx.simulate = async (role, f, a, o) => {
      if (f === "ClaimPending") await new Promise((r) => setTimeout(r, 200));
      return orig(role, f, a, o);
    };
    const r = await env.core.link({ token, address: ADDR_BOB });
    expect(r).toMatchObject({ remaining: 1, remainingCapped: false });
  });

  it("does not report the same Flick as delivered and still pending after a read outage", async () => {
    env = makeCore();
    env.tx.bindPayout = { count: 1, amount: 1_000_000 };
    env.chain.pending.set("discord:222", { count: 1, total: 1_000_000, ids: [1] });
    env.tx.onSend = () => {
      env.chain.pendingOf = async () => { throw Error("RPC unavailable"); };
    };
    const { token } = env.tokens!.issue("discord:222", nowSec());
    expect(await env.core.link({ token, address: ADDR_BOB })).toMatchObject({
      delivered: 1, deliveredAmount: 1_000_000, remaining: null, remainingCapped: false,
    });
  });

  it("keeps the queue unknown on a same-address retry if PendingOf fails", async () => {
    env = makeCore();
    env.chain.bindings.set("discord:222", ADDR_BOB);
    env.chain.pendingOf = async () => { throw Error("RPC unavailable"); };
    const { token } = env.tokens!.issue("discord:222", nowSec());
    expect(await env.core.link({ token, address: ADDR_BOB })).toMatchObject({
      alreadyLinked: true, delivered: 0, remaining: null,
    });
    expect(env.tx.sends()).toHaveLength(0);
  });

  it("is single-use", async () => {
    env = makeCore();
    const { token } = env.tokens!.issue("discord:222", nowSec());
    await env.core.link({ token, address: ADDR_BOB });
    await expect(env.core.link({ token, address: ADDR_BOB })).rejects.toMatchObject({ status: 409, code: "token_used" });
  });

  it("refuses when the handle is already bound", async () => {
    env = makeCore();
    env.chain.bindings.set("discord:222", ADDR_ALICE);
    const { token } = env.tokens!.issue("discord:222", nowSec());
    await expect(env.core.link({ token, address: ADDR_BOB })).rejects.toMatchObject({ status: 409, code: "already_bound" });
    expect(env.tx.calls).toHaveLength(0);
  });

  it("a retry for the address the handle already receives at is a success (lost answer), without a Bind", async () => {
    env = makeCore();
    env.chain.bindings.set("discord:222", ADDR_BOB);
    const { token } = env.tokens!.issue("discord:222", nowSec());
    await expect(env.core.link({ token, address: ADDR_BOB })).resolves.toMatchObject({ alreadyLinked: true, txHash: "", delivered: 0, remaining: 0 });
    expect(env.tx.calls).toHaveLength(0);
  });

  it("refuses bad tokens, expired tokens and bad addresses", async () => {
    env = makeCore();
    const { token } = env.tokens!.issue("discord:222", nowSec());
    await expect(env.core.link({ token: token + "x", address: ADDR_BOB })).rejects.toMatchObject({ status: 400, code: "bad_token" });
    await expect(env.core.link({ token, address: "g1bad" })).rejects.toMatchObject({ status: 400, code: "bad_address" });
    await expect(env.core.link(null)).rejects.toMatchObject({ status: 400 });
    env.clock.t += 601_000;
    await expect(env.core.link({ token, address: ADDR_BOB })).rejects.toMatchObject({ status: 410, code: "token_expired" });
  });

  it("frees the token again when the chain refuses the bind", async () => {
    env = makeCore();
    const { token } = env.tokens!.issue("discord:222", nowSec());
    env.tx.simulateError = () => "daily bind cap reached; try again later";
    await expect(env.core.link({ token, address: ADDR_BOB })).rejects.toMatchObject({ status: 409, code: "bind_rejected" });
    env.tx.simulateError = () => null;
    // The refusal is remembered for this (handle, address) for a while, but
    // the token is free again, so another address works right away.
    await expect(env.core.link({ token, address: ADDR_ALICE })).resolves.toMatchObject({ delivered: 0 });
  });

  it.each([
    ["handle already bound", 409, "bind_rejected", "This account already has a receiving address. Ask the bot with /link to change it.", "already_bound"],
    ["only an active attester can bind", 409, "bind_rejected", "Setting a receiving address isn’t available right now. Please try again later.", "attester"],
    ["weird new panic at http://10.0.0.1:26657", 409, "bind_rejected", "The chain refused the link. Ask the bot for a new one with /link.", "other"],
  ])("maps the realm panic %j to a friendly message", async (panic, status, code, message, reason) => {
    env = makeCore();
    const { token } = env.tokens!.issue("discord:222", nowSec());
    env.tx.simulateError = () => panic;
    await expect(env.core.link({ token, address: ADDR_BOB })).rejects.toMatchObject({ status, code, message, reason });
  });

  it("a transient Bind failure is 503 without gnokey text, and the token stays usable", async () => {
    env = makeCore();
    const { token } = env.tokens!.issue("discord:222", nowSec());
    env.tx.simulateTransient = () => 'Error: Post "http://10.0.0.1:26657": connection refused';
    const err = await env.core.link({ token, address: ADDR_BOB }).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: "chain_unavailable" });
    expect(err.message).not.toMatch(/http|Post/);
    env.tx.simulateTransient = () => null;
    await expect(env.core.link({ token, address: ADDR_BOB })).resolves.toMatchObject({ delivered: 0 });
  });

  it("refuses the realm's own address before any chain call or simulation, and keeps the token", async () => {
    env = makeCore({ realmPath: "gno.land/r/test/flick" });
    const self = realmAddress("gno.land/r/test/flick");
    const { token } = env.tokens!.issue("discord:222", nowSec());
    await expect(env.core.link({ token, address: self })).rejects.toMatchObject({ status: 409, code: "bind_rejected", reason: "bad_address" });
    expect(env.tx.calls).toHaveLength(0);
    expect(env.chain.calls).toHaveLength(0);
    await expect(env.core.link({ token, address: ADDR_BOB })).resolves.toMatchObject({ delivered: 0 });
  });

  it("remembers a realm refusal per (handle, address) for 5 minutes", async () => {
    env = makeCore();
    const sims = () => env.tx.calls.filter((c) => c.kind === "simulate" && c.func === "Bind").length;
    env.tx.simulateError = () => "address is not allowed";
    const t1 = env.tokens!.issue("discord:222", nowSec()).token;
    await expect(env.core.link({ token: t1, address: ADDR_BOB })).rejects.toMatchObject({ code: "bind_rejected" });
    expect(sims()).toBe(1);
    // Same (handle, address), even with a fresh token: refused without simulating.
    const t2 = env.tokens!.issue("discord:222", nowSec()).token;
    await expect(env.core.link({ token: t2, address: ADDR_BOB })).rejects.toMatchObject({ code: "bind_rejected" });
    expect(sims()).toBe(1);
    // Another handle with the same address is simulated.
    const t3 = env.tokens!.issue("discord:333", nowSec()).token;
    await expect(env.core.link({ token: t3, address: ADDR_BOB })).rejects.toMatchObject({ code: "bind_rejected" });
    expect(sims()).toBe(2);
    // After 5 minutes the realm is asked again.
    env.clock.t += 5 * 60_000;
    env.tx.simulateError = () => null;
    const t4 = env.tokens!.issue("discord:222", nowSec()).token;
    await expect(env.core.link({ token: t4, address: ADDR_BOB })).resolves.toMatchObject({ delivered: 0 });
    expect(sims()).toBe(3);
  });

  it(`gives a refused token back at most BIND_PANIC_RETRIES (${BIND_PANIC_RETRIES}) times`, async () => {
    env = makeCore();
    env.tx.simulateError = () => "address is not allowed";
    const { token } = env.tokens!.issue("discord:222", nowSec());
    const addrs = [ADDR_BOB, ADDR_ALICE, ADDR_RELAYER, ADDR_ATTESTER];
    for (let i = 0; i < BIND_PANIC_RETRIES; i++) {
      await expect(env.core.link({ token, address: addrs[i] })).rejects.toMatchObject({ code: "bind_rejected" });
    }
    env.tx.simulateError = () => null;
    await expect(env.core.link({ token, address: addrs[BIND_PANIC_RETRIES] })).rejects.toMatchObject({ status: 409, code: "token_used" });
    expect(env.tx.calls.filter((c) => c.func === "Bind" && c.kind === "simulate")).toHaveLength(BIND_PANIC_RETRIES);
  });

  it("'only an active attester' blocks every Bind for 60 s without simulating", async () => {
    env = makeCore();
    const sims = () => env.tx.calls.filter((c) => c.kind === "simulate" && c.func === "Bind").length;
    env.tx.simulateError = () => "only an active attester can bind";
    const t1 = env.tokens!.issue("discord:222", nowSec()).token;
    await expect(env.core.link({ token: t1, address: ADDR_BOB })).rejects.toMatchObject({ code: "bind_rejected", reason: "attester" });
    env.tx.simulateError = () => null;
    const t2 = env.tokens!.issue("discord:333", nowSec()).token;
    await expect(env.core.link({ token: t2, address: ADDR_ALICE })).rejects.toMatchObject({ code: "bind_rejected", reason: "attester" });
    expect(sims()).toBe(1);
    env.clock.t += 59_000;
    await expect(env.core.link({ token: t2, address: ADDR_ALICE })).rejects.toMatchObject({ reason: "attester" });
    env.clock.t += 1_000;
    await expect(env.core.link({ token: t2, address: ADDR_ALICE })).resolves.toMatchObject({ delivered: 0 });
    expect(sims()).toBe(2);
  });

  it("an already-linked retry wins over a cached refusal and over the attester block", async () => {
    env = makeCore();
    env.tx.simulateError = () => "only an active attester can bind";
    const t1 = env.tokens!.issue("discord:222", nowSec()).token;
    await expect(env.core.link({ token: t1, address: ADDR_BOB })).rejects.toMatchObject({ reason: "attester" });
    // Meanwhile the Bind landed some other way (e.g. a first request whose answer was lost).
    env.chain.bindings.set("discord:222", ADDR_BOB);
    const t2 = env.tokens!.issue("discord:222", nowSec()).token;
    await expect(env.core.link({ token: t2, address: ADDR_BOB })).resolves.toMatchObject({ alreadyLinked: true, txHash: "" });
    // Same with a cached (handle, address) refusal.
    env = makeCore();
    env.tx.simulateError = () => "address is not allowed";
    const t3 = env.tokens!.issue("discord:333", nowSec()).token;
    await expect(env.core.link({ token: t3, address: ADDR_ALICE })).rejects.toMatchObject({ code: "bind_rejected" });
    env.chain.bindings.set("discord:333", ADDR_ALICE);
    const t4 = env.tokens!.issue("discord:333", nowSec()).token;
    await expect(env.core.link({ token: t4, address: ADDR_ALICE })).resolves.toMatchObject({ alreadyLinked: true });
  });

  it("is disabled without a bind secret", async () => {
    env = makeCore({ tokens: false });
    await expect(env.core.link({ token: "a.b", address: ADDR_BOB })).rejects.toMatchObject({ status: 503 });
    expect(await env.core.claimFor("discord", "222")).toMatchObject({ kind: "error" });
  });
});
