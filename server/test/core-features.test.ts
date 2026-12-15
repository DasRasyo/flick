import { afterEach, describe, expect, it } from "vitest";
import { BotCore, type Announcer } from "../src/bot/core.js";
import { BotStore, type Fate, type Intent } from "../src/bot/store.js";
import { BusyError } from "../src/util/queue.js";
import { claimText } from "../src/bot/text.js";
import { ADDR_ALICE, ADDR_BOB, envelope, flush, wireClaimPending } from "./fakes.js";
import { alice, bob, makeCore, SECRET, WEB } from "./helpers.js";
import { BindTokens } from "../src/util/bindtoken.js";
import { FakeChain, FakeTx } from "./fakes.js";

let env: ReturnType<typeof makeCore>;
afterEach(() => env?.store.close());

const nowSec = () => Math.floor(env.clock.t / 1000);

function recorder() {
  const announced: Intent[] = [];
  const edits: [string, Fate][] = [];
  const dms: [string, string][] = [];
  const a: Announcer = {
    announce: async (i) => {
      announced.push(i);
      return "msg-" + announced.length;
    },
    updateAnnouncement: async (i, f) => void edits.push([i.id, f]),
    dm: async (u, text) => {
      dms.push([u, text]);
      return true;
    },
  };
  return { a, announced, edits, dms };
}

async function newIntent(p: Partial<Parameters<BotCore["createIntent"]>[0]> = {}) {
  const r = await env.core.createIntent({
    platform: "discord",
    guildId: "g1",
    channelId: "c1",
    sender: alice,
    recipient: bob,
    amountText: "5",
    memo: "",
    ...p,
  });
  if (!r.ok) throw new Error(r.error);
  return r.intent;
}

/** Intent confirmed on chain with a waiting envelope `envId`, announced. */
async function announcedWaiting(envId = 4, expires = 1_800_000_000 + 7 * 86400) {
  const rec = recorder();
  env.core.registerAnnouncer("discord", rec.a);
  const intent = await newIntent();
  await env.core.setSender(intent.id, { address: ADDR_ALICE });
  env.chain.envelopes.set(envId, envelope({ id: envId, kind: "handle", key: "discord:222", amount: 5_000_000, expires }));
  env.chain.intents.set(`${ADDR_ALICE}/${intent.id}`, {
    sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: envId, direct: false, at: 1,
  });
  await env.core.pollOnce();
  return { intent: env.store.getIntent(intent.id)!, ...rec };
}

describe("memo rules match the realm", () => {
  it.each([
    ["zero width space", "a​b"],
    ["ZWNJ", "a‌b"],
    ["LRM", "a‎b"],
    ["RLM", "a‏b"],
    ["bidi embedding", "a‪b"],
    ["bidi override", "a‮b"],
    ["bidi isolate", "a⁦b"],
    ["BOM", "﻿a"],
    ["C1 control", "a\u0085b"],
    ["DEL", "a\u007fb"],
    ["NUL", "a\u0000b"],
    ["lone surrogate", "a\ud800b"],
  ])("refuses a note with %s (friendly message, no intent)", async (_n, memo) => {
    env = makeCore();
    const r = await env.core.createIntent({ platform: "discord", guildId: "g", channelId: "c", sender: alice, recipient: bob, amountText: "1", memo });
    expect(r).toEqual({ ok: false, error: "The note contains invisible or control characters. Please use plain text." });
    expect(env.store.listPending()).toHaveLength(0);
  });

  it("allows the zero-width joiner (emoji) and turns line breaks into spaces", async () => {
    env = makeCore();
    const i = await newIntent({ memo: "team 👩‍💻\nthanks\t!" });
    expect(i.memo).toBe("team 👩‍💻 thanks !");
  });

  it("refuses more than 140 bytes", async () => {
    env = makeCore();
    expect(await env.core.createIntent({ platform: "discord", guildId: "g", channelId: "c", sender: alice, recipient: bob, amountText: "1", memo: "é".repeat(71) }))
      .toMatchObject({ ok: false, error: /too long: keep it to about 140 characters \(emoji count more\)/ });
    await expect(newIntent({ memo: "é".repeat(70) })).resolves.toBeTruthy();
  });

  it("rejects a self-send in English", async () => {
    env = makeCore();
    const r = await env.core.createIntent({ platform: "discord", guildId: "g", channelId: "c", sender: alice, recipient: alice, amountText: "1" });
    expect(r).toEqual({ ok: false, error: "Choose someone else. You can’t send GNOT to yourself." });
  });
});

describe("intent TTL and late sends", () => {
  it("refuses setSender after the TTL with 410 intent_expired", async () => {
    env = makeCore();
    const i = await newIntent();
    env.clock.t += 900_000;
    await expect(env.core.setSender(i.id, { address: ADDR_ALICE })).rejects.toMatchObject({ status: 410, code: "intent_expired" });
  });

  it("confirms and announces a send that lands after the TTL, within 24 h", async () => {
    env = makeCore();
    const rec = recorder();
    env.core.registerAnnouncer("discord", rec.a);
    const i = await newIntent();
    await env.core.setSender(i.id, { address: ADDR_ALICE });
    env.clock.t += 901_000;
    await env.core.pollOnce();
    expect(env.store.getIntent(i.id)!.status).toBe("expired");
    // The wallet signed late.
    env.chain.intents.set(`${ADDR_ALICE}/${i.id}`, { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 0, direct: true, at: 5 });
    env.clock.t += 3_600_000;
    await env.core.pollOnce();
    expect(env.store.getIntent(i.id)!.status).toBe("confirmed");
    expect(rec.announced.map((x) => x.id)).toEqual([i.id]);
  });

  it("stops looking after the 24 h grace period, and never for intents without a sender", async () => {
    env = makeCore();
    const i = await newIntent();
    const j = await newIntent();
    await env.core.setSender(i.id, { address: ADDR_ALICE });
    env.clock.t += 901_000 + 86_400_000 + 1000;
    await env.core.pollOnce(); // both expire
    env.chain.intents.set(`${ADDR_ALICE}/${i.id}`, { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 0, direct: true, at: 5 });
    env.clock.t += 61_000;
    env.chain.calls = [];
    await env.core.pollOnce();
    expect(env.store.getIntent(i.id)!.status).toBe("expired");
    expect(env.store.getIntent(j.id)!.status).toBe("expired");
    expect(env.chain.calls).not.toContain("intentStatus");
  });
});

describe("claim outcomes", () => {
  function bound(opts: { probation?: boolean; fee?: number; count?: number } = {}) {
    env = makeCore();
    wireClaimPending(env.chain, env.tx);
    env.chain.bindings.set("discord:222", ADDR_BOB);
    if (opts.probation) env.chain.probation.add("discord:222");
    for (let i = 1; i <= (opts.count ?? 2); i++) {
      env.chain.envelopes.set(i, envelope({ id: i, kind: "handle", key: "discord:222", amount: 1_000_000, fee: opts.fee ?? 20_000 }));
    }
  }

  it("gas price above the cap: says fees are high instead of 'delivering', sends nothing", async () => {
    bound({ count: 2 });
    env.tx.priceTooHigh = true;
    expect(await env.core.claimFor("discord", bob.id)).toEqual({ kind: "fee_too_low" });
    await flush();
    expect(env.tx.sends()).toEqual([]);
  });

  it("delivering: sends everything, then DMs the recipient once", async () => {
    bound({ count: 7 });
    const rec = recorder();
    env.core.registerAnnouncer("discord", rec.a);
    expect(await env.core.claimFor("discord", bob.id)).toEqual({ kind: "delivering", amount: 7_000_000, probation: false });
    await flush();
    expect(env.tx.sends("ClaimPending").map((c) => c.args[1])).toEqual(["5", "5"]); // batches of 5: 5 + the remaining 2
    expect(rec.dms).toEqual([["222", "✓ 7 GNOT arrived at g1z2pl…sjsg.\n\nWant to pass it on? Use `/flick` in a server with Flick."]]);
  });

  it("on probation: reports the first batch and the (true) daily-limit line", async () => {
    bound({ probation: true, count: 7 });
    const o = await env.core.claimFor("discord", bob.id);
    expect(o).toEqual({ kind: "delivering", amount: 5_000_000, probation: true });
    await flush();
  });

  it("does not promise the amount of a skipped envelope on probation", async () => {
    bound({ probation: true, count: 2 });
    const rec = recorder();
    env.core.registerAnnouncer("discord", rec.a);
    env.chain.envelopes.get(1)!.amount = 10_000_000;
    env.tx.returned = () => "(1 int)";
    env.tx.onSend = () => { env.chain.envelopes.delete(2); };
    env.tx.simulateError = () => env.chain.envelopes.has(2) ? null : "daily bind cap reached";
    const outcome = await env.core.claimFor("discord", bob.id);
    expect(outcome).toEqual({ kind: "delivering", amount: null, probation: true });
    expect(claimText(outcome, "discord")).not.toContain("10 GNOT");
    await flush();
    expect(rec.dms[0]?.[1]).toMatch(/^✓ 1 GNOT arrived/);
  });

  it("capped by the daily limit → capped (keeper delivers later)", async () => {
    bound({ probation: true });
    env.tx.simulateError = () => "daily bind cap reached (per-binding or overall limit for recently linked handles); try again later";
    expect(await env.core.claimFor("discord", bob.id)).toEqual({ kind: "capped" });
    expect(env.tx.sends()).toHaveLength(0);
  });

  it("fee too low → nothing broadcast", async () => {
    bound({ fee: 100 });
    expect(await env.core.claimFor("discord", bob.id)).toEqual({ kind: "fee_too_low" });
    expect(env.tx.sends()).toHaveLength(0);
  });

  it("unfunded relayer and full queue", async () => {
    bound();
    env.tx.simulateError = () => "insufficient funds to pay for fees";
    expect(await env.core.claimFor("discord", bob.id)).toEqual({ kind: "unfunded" });
    bound();
    env.tx.throwError = () => new BusyError();
    // Queue capacity and the per-account cooldown have separate messages.
    const o = await env.core.claimFor("discord", bob.id);
    expect(o).toEqual({ kind: "relay_busy" });
    expect(claimText(o, "discord")).toBe("I’m processing other payments. Try /claim again in a minute.");
    expect(claimText({ kind: "busy" }, "discord")).toBe("You just checked for Flicks. Please wait 30 seconds before using /claim again.");
  });

  it("nothing waiting tells the receiving address", async () => {
    bound({ count: 0 });
    expect(await env.core.claimFor("discord", bob.id)).toEqual({ kind: "nothing_waiting", address: ADDR_BOB });
  });

  it("/link when already bound → the rebind page", async () => {
    bound();
    expect(await env.core.linkFor("discord", bob.id)).toEqual({
      kind: "already_bound",
      address: ADDR_BOB,
      rebindUrl: `${WEB}/link#rebind=discord%3A222`,
    });
    env.chain.bindings.clear();
    const o = await env.core.linkFor("discord", bob.id);
    expect(o.kind).toBe("bind");
    if (o.kind === "bind") expect(o.url).toMatch(new RegExp(`^${WEB}/link#t=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+&p=discord$`));
    const tg = await env.core.linkFor("telegram", bob.id);
    if (tg.kind !== "bind") throw new Error("expected a bind link");
    expect(tg.url).toMatch(new RegExp(`^${WEB}/link#t=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+&p=telegram$`));
    // The web reads the fragment as URLSearchParams.
    const frag = new URLSearchParams(new URL(tg.url).hash.slice(1));
    expect(frag.get("p")).toBe("telegram");
    expect(env.tokens!.verify(frag.get("t"), nowSec()).ok).toBe(true);
  });
});

describe("post-delivery DMs", () => {
  it("does not announce a concurrent cancellation as a delivery during Bind", async () => {
    env = makeCore();
    const rec = recorder();
    env.core.registerAnnouncer("discord", rec.a);
    env.chain.pending.set("discord:222", { count: 1, total: 2_500_000, ids: [1] });
    env.tx.onSend = () => env.chain.pending.delete("discord:222");
    const { token } = env.tokens!.issue("discord:222", nowSec());
    const result = await env.core.link({ token, address: ADDR_BOB });
    await flush();
    expect(result).toMatchObject({ delivered: 0, deliveredAmount: 0, remaining: 0 });
    expect(rec.dms).toEqual([]);
  });

  it("after a Bind that delivered", async () => {
    env = makeCore();
    env.tx.bindPayout = { count: 1, amount: 2_500_000 };
    const rec = recorder();
    env.core.registerAnnouncer("discord", rec.a);
    env.chain.pending.set("discord:222", { count: 1, total: 2_500_000, ids: [1] });
    env.tx.onSend = (f) => f === "Bind" && env.chain.pending.set("discord:222", { count: 0, total: 0, ids: [] });
    const { token } = env.tokens!.issue("discord:222", nowSec());
    await env.core.link({ token, address: ADDR_BOB });
    await flush();
    expect(rec.dms).toEqual([["222", "✓ 2.5 GNOT arrived at g1z2pl…sjsg.\n\nWant to pass it on? Use `/flick` in a server with Flick."]]);
  });

  it("Telegram gets the reply-based /flick hint", async () => {
    env = makeCore();
    const rec = recorder();
    env.core.registerAnnouncer("telegram", rec.a);
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    env.chain.bindings.set("telegram:333", ADDR_BOB);
    await env.core.notifyReceived("telegram:222", 2_125_000);
    await env.core.notifyReceived("telegram:333", 2_125_000);
    await env.core.notifyReceived("telegram:222", 1_000_000);
    await env.core.notifyReceived("telegram:444", 1_000_000); // not bound (or chain unreachable): no DM
    expect(rec.dms).toEqual([
      ["222", "✓ 2.125 GNOT arrived at g1z2pl…sjsg.\n\nWant to pass it on? Reply to a friend in a group with /flick followed by the amount in GNOT."],
      ["333", "✓ 2.125 GNOT arrived at g1z2pl…sjsg.\n\nWant to pass it on? Reply to a friend in a group with /flick followed by the amount in GNOT."],
      ["222", "✓ 1 GNOT arrived at g1z2pl…sjsg.\n\nWant to pass it on? Reply to a friend in a group with /flick followed by the amount in GNOT."],
    ]);
  });

  it("after a direct delivery is announced", async () => {
    env = makeCore();
    const rec = recorder();
    env.core.registerAnnouncer("discord", rec.a);
    const i = await newIntent();
    await env.core.setSender(i.id, { address: ADDR_ALICE });
    env.chain.intents.set(`${ADDR_ALICE}/${i.id}`, { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 0, direct: true, at: 1 });
    env.chain.bindings.set("discord:222", ADDR_BOB);
    await env.core.pollOnce();
    await flush();
    expect(rec.dms).toEqual([["222", "✓ 5 GNOT arrived at g1z2pl…sjsg.\n\nWant to pass it on? Use `/flick` in a server with Flick."]]);
    expect(env.store.getIntent(i.id)!.fate).toBeNull(); // direct: nothing to track
  });

  it("maps an unfunded attester to 503 relay_unfunded", async () => {
    env = makeCore();
    env.tx.simulateError = () => "insufficient funds to pay for fees";
    const { token } = env.tokens!.issue("discord:222", nowSec());
    await expect(env.core.link({ token, address: ADDR_BOB })).rejects.toMatchObject({ status: 503, code: "relay_unfunded" });
  });
});

describe("announcement tracking", () => {
  it("stores the message id and tracks the waiting envelope", async () => {
    env = makeCore();
    const { intent } = await announcedWaiting();
    expect(intent).toMatchObject({ announceMsgId: "msg-1", fate: "open", envelopeExpires: 1_800_000_000 + 7 * 86400 });
  });

  it("records the height at which the waiting envelope was seen open", async () => {
    env = makeCore();
    env.events!.height = 120;
    const { intent } = await announcedWaiting();
    expect(intent.fateScanned).toBe(120);
    env.events!.height = 130;
    await env.core.trackAnnounced();
    expect(env.store.getIntent(intent.id)!.fateScanned).toBe(130); // still open at 130
  });

  it.each([
    ["claimed", "Claimed"],
    ["cancelled", "Cancelled"],
    ["refunded", "Refunded"],
  ] as const)("edits the announcement once when the chain says %s", async (fate, event) => {
    env = makeCore();
    const { intent, edits } = await announcedWaiting();
    await env.core.trackAnnounced();
    expect(edits).toHaveLength(0); // still open
    env.chain.envelopes.delete(4);
    env.events!.emit(131, "Cancelled", 99); // another envelope: ignored
    env.events!.emit(140, event, 4);
    env.events!.height = 160;
    await env.core.trackAnnounced();
    await env.core.trackAnnounced();
    expect(edits).toEqual([[intent.id, fate]]);
    expect(env.store.getIntent(intent.id)).toMatchObject({ fate, fateEdited: true });
  });

  it("never infers 'claimed' from a binding: a cancel before the recipient linked is reported as cancelled", async () => {
    env = makeCore();
    const { intent, edits } = await announcedWaiting();
    env.chain.envelopes.delete(4);
    env.chain.bindings.set("discord:222", ADDR_BOB);
    env.events!.emit(105, "Cancelled", 4);
    await env.core.trackAnnounced();
    expect(edits).toEqual([[intent.id, "cancelled"]]);
  });

  it("only scans blocks after the last height the envelope was seen open", async () => {
    env = makeCore();
    await announcedWaiting(); // seen open at 100
    env.events!.height = 500;
    await env.core.trackAnnounced(); // still open at 500
    env.chain.envelopes.delete(4);
    env.events!.emit(505, "Claimed", 4);
    env.events!.calls = [];
    await env.core.trackAnnounced();
    expect(env.events!.calls).toEqual(["blockchain 501-505", "block_results 505"]);
  });

  it("reports a neutral 'gone' when the node can't serve block results", async () => {
    env = makeCore();
    const { intent, edits } = await announcedWaiting();
    env.chain.envelopes.delete(4);
    env.events!.unsupported = true;
    env.events!.height = 110;
    await env.core.trackAnnounced();
    expect(edits).toEqual([[intent.id, "gone"]]);
  });

  it("reports 'gone' (not a guess) after two passes without a settling event", async () => {
    env = makeCore();
    const { intent, edits } = await announcedWaiting();
    env.chain.envelopes.delete(4);
    env.events!.height = 110;
    await env.core.trackAnnounced();
    expect(edits).toHaveLength(0); // one more look: the event may be in the next block
    env.events!.emit(111, "Claimed", 4); // it was
    await env.core.trackAnnounced();
    expect(edits).toEqual([[intent.id, "claimed"]]);

    env = makeCore();
    const second = await announcedWaiting();
    env.chain.envelopes.delete(4);
    await env.core.trackAnnounced();
    await env.core.trackAnnounced();
    expect(second.edits).toEqual([[second.intent.id, "gone"]]);
  });

  it("reports 'gone' without an event reader, and when the open height is unknown", async () => {
    env = makeCore({ events: false });
    const { intent, edits } = await announcedWaiting();
    expect(intent.fateScanned).toBeNull();
    env.chain.envelopes.delete(4);
    env.chain.bindings.set("discord:222", ADDR_BOB);
    await env.core.trackAnnounced();
    expect(edits).toEqual([[intent.id, "gone"]]);
  });

  it("keeps scanning in later passes when the per-pass budget runs out", async () => {
    env = makeCore();
    const store = env.store;
    const core = new BotCore(store, env.chain, env.tx, env.tokens, {
      chainId: "dev", webUrl: WEB, intentTtlSec: 900, bindTokenTtlSec: 600, events: env.events, fateScanBudget: 4, now: () => env.clock.t,
    });
    env.core = core;
    const { intent, edits } = await announcedWaiting(); // open at 100
    env.chain.envelopes.delete(4);
    for (let h = 101; h <= 112; h++) env.events!.emit(h, "Paid", 1); // busy blocks
    env.events!.emit(113, "Refunded", 4);
    await core.trackAnnounced();
    expect(edits).toHaveLength(0);
    expect(store.getIntent(intent.id)!.fateScanned).toBeGreaterThan(100);
    for (let i = 0; i < 5 && edits.length === 0; i++) await core.trackAnnounced();
    expect(edits).toEqual([[intent.id, "refunded"]]);
  });

  it("a failing envelope query skips only that envelope, and all open fates are checked in turn", async () => {
    env = makeCore();
    const core = new BotCore(env.store, env.chain, env.tx, env.tokens, {
      chainId: "dev", webUrl: WEB, intentTtlSec: 900, bindTokenTtlSec: 600, events: env.events, fatePageSize: 2, now: () => env.clock.t,
    });
    env.core = core;
    const announced = [];
    for (let id = 1; id <= 5; id++) announced.push(await announcedWaiting(id));
    const last = announced[announced.length - 1]!; // the announcer registered last receives every edit
    for (const id of [1, 2, 3, 4, 5]) env.chain.envelopes.delete(id);
    for (const id of [1, 2, 3, 4, 5]) env.events!.emit(101, "Claimed", id);
    const orig = env.chain.envelopeOf.bind(env.chain);
    env.chain.envelopeOf = async (id) => {
      if (id === 1) throw new Error("rpc unreachable");
      return orig(id);
    };
    for (let i = 0; i < 4; i++) await core.trackAnnounced();
    const settled = announced.map((a) => env.store.getIntent(a.intent.id)!.fate);
    expect(settled).toEqual(announced.map((a) => (a.intent.envelopeId === 1 ? "open" : "claimed")));
    expect(last.edits.length).toBe(4);
  });

  it("reaches a settled envelope behind five persistently failing reads", async () => {
    env = makeCore();
    for (let id = 1; id <= 6; id++) await announcedWaiting(id);
    const last = env.store.listOpenFates()[5]!;
    env.chain.envelopeOf = async (id) => {
      if (id !== last.envelopeId) throw new Error("read failed");
      return null;
    };
    env.events!.emit(101, "Claimed", last.envelopeId!);
    await env.core.trackAnnounced();
    await env.core.trackAnnounced();
    expect(env.store.getIntent(last.id)?.fate).toBe("claimed");
  });

  it("keeps the reminder available if its chat adapter was offline", async () => {
    env = makeCore();
    const { a, dms, intent } = await announcedWaiting(4, nowSec() + 3600);
    env.core.registerAnnouncer("discord", { announce: a.announce });
    await env.core.trackAnnounced();
    expect(env.store.getIntent(intent.id)?.nudgedAt).toBeNull();
    env.core.registerAnnouncer("discord", a);
    await env.core.trackAnnounced();
    expect(dms).toHaveLength(1);
  });

  it("retries a failed edit at most 3 times", async () => {
    env = makeCore();
    const { a } = await announcedWaiting();
    let tries = 0;
    a.updateAnnouncement = async () => {
      tries++;
      throw new Error("no access");
    };
    env.chain.envelopes.delete(4);
    env.events!.emit(101, "Cancelled", 4);
    for (let i = 0; i < 5; i++) await env.core.trackAnnounced();
    expect(tries).toBe(3);
  });

  it("nudges the recipient once when a Flick expires within 24 h", async () => {
    env = makeCore();
    const expires = nowSec() + 30 * 3600;
    const { dms } = await announcedWaiting(4, expires);
    await env.core.trackAnnounced();
    expect(dms).toHaveLength(0);
    env.clock.t += 10 * 3600_000; // 20 h left
    await env.core.trackAnnounced();
    await env.core.trackAnnounced();
    expect(dms).toEqual([["222", "5 GNOT is waiting for you. Use /claim within about 20 hours. After that, the sender can get a refund."]]);
  });
});

describe("expiry nudge wording", () => {
  it("says 'about 1 hour' (singular) when under ~1.5 h are left", async () => {
    env = makeCore();
    const { dms } = await announcedWaiting(4, nowSec() + 50 * 60);
    await env.core.trackAnnounced();
    expect(dms).toEqual([["222", "5 GNOT is waiting for you. Use /claim within about 1 hour. After that, the sender can get a refund."]]);
  });
});

describe("intent view, links, stats, request", () => {
  it("adds real usernames when known", async () => {
    env = makeCore();
    const i = await newIntent({ sender: { ...alice, username: "alice_dev" }, recipient: { ...bob, username: "bobby" } });
    const v = await env.core.intentView(i.id);
    expect(v).toMatchObject({ senderName: "Alice", senderUsername: "alice_dev", recipientName: "Bob", recipientUsername: "bobby" });
    const j = await newIntent();
    const w = await env.core.intentView(j.id);
    expect("senderUsername" in w).toBe(false);
  });

  it("builds gnoweb proof links", () => {
    const store = new BotStore(":memory:");
    const core = new BotCore(store, new FakeChain(), new FakeTx(), new BindTokens(SECRET), {
      chainId: "dev", webUrl: WEB, intentTtlSec: 900, bindTokenTtlSec: 600, gnowebUrl: "https://gno.land", realmPath: "gno.land/r/g1abc/flick",
    });
    expect(core.realmUrl()).toBe("https://gno.land/r/g1abc/flick");
    expect(core.proofUrl({ direct: false, envelopeId: 12 })).toBe("https://gno.land/r/g1abc/flick:e/12");
    expect(core.proofUrl({ direct: true, envelopeId: 0 })).toBe("https://gno.land/r/g1abc/flick");
    store.close();
    env = makeCore();
    expect(env.core.proofUrl({ direct: false, envelopeId: 3 })).toBe(""); // no gnoweb configured
  });

  it("stats come from the realm", async () => {
    env = makeCore();
    expect((await env.core.stats()).stats).toMatchObject({ envelopes: 63, delivered: 14_300_000 });
  });

  it("/request needs a receiving address, then builds a /pay link", async () => {
    env = makeCore();
    expect(await env.core.requestLink("telegram", "222", "5", "")).toMatchObject({ ok: false, needsAddress: true, error: /\/link/ });
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    const r = await env.core.requestLink("telegram", "222", "2,5", "lunch & co");
    if (!r.ok) throw new Error(r.error);
    const u = new URL(r.url);
    expect(u.origin + u.pathname).toBe(`${WEB}/pay`);
    expect(u.searchParams.get("to")).toBe(ADDR_BOB);
    expect(u.searchParams.get("amount")).toBe("2.5");
    const r3 = await env.core.requestLink("telegram", "222", "2,1250", "");
    if (!r3.ok) throw new Error(r3.error);
    expect(new URL(r3.url).searchParams.get("amount")).toBe("2.1250");
    expect(u.searchParams.get("note")).toBe("lunch & co");
    expect(u.searchParams.get("ref")).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(await env.core.requestLink("telegram", "222", "0.01", "")).toMatchObject({ ok: false, error: /minimum/ });
    expect(await env.core.requestLink("telegram", "222", "", "")).toMatchObject({ ok: false, error: /\/request 5/ });
    expect(await env.core.requestLink("telegram", "222", "1", "x‮y")).toMatchObject({ ok: false, error: /invisible/ });
  });
});

describe("rate limits count only valid requests", () => {
  it("typos in /flick don't lock the sender out", async () => {
    env = makeCore();
    const base = { platform: "discord" as const, guildId: "g", channelId: "c", sender: alice, recipient: bob };
    for (let i = 0; i < 15; i++) expect(await env.core.createIntent({ ...base, amountText: "abc" })).toMatchObject({ ok: false, error: /not an amount/ });
    expect(await env.core.createIntent({ ...base, amountText: "1" })).toMatchObject({ ok: true });
    // Valid requests still stop at 10 a minute.
    for (let i = 0; i < 9; i++) await env.core.createIntent({ ...base, amountText: "1" });
    expect(await env.core.createIntent({ ...base, amountText: "1" })).toMatchObject({ ok: false, error: /Too many/ });
  });

  it("typos in /request don't lock the user out; endless attempts are still capped", async () => {
    env = makeCore();
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    for (let i = 0; i < 12; i++) await env.core.requestLink("telegram", "222", "abc", "");
    expect(await env.core.requestLink("telegram", "222", "5", "")).toMatchObject({ ok: true });
    for (let i = 0; i < 20; i++) await env.core.requestLink("telegram", "222", "abc", "");
    expect(await env.core.requestLink("telegram", "222", "5", "")).toMatchObject({ ok: false, error: /Too many/ });
  });
});

describe("an envelope already gone at the first check", () => {
  async function sentThenGone(event: "Claimed" | "Cancelled" | "Refunded" | null, beforePoll?: () => void) {
    env = makeCore();
    const rec = recorder();
    env.core.registerAnnouncer("discord", rec.a);
    const intent = await newIntent();
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    env.chain.intents.set(`${ADDR_ALICE}/${intent.id}`, {
      sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 9, direct: false, at: 1,
    });
    beforePoll?.();
    // The recipient bound right away: the envelope was claimed before the first poll.
    if (event) env.events!.emit(150, event, 9);
    env.chain.bindings.set("discord:222", ADDR_BOB);
    await env.core.pollOnce();
    await flush();
    return { intent: env.store.getIntent(intent.id)!, ...rec };
  }

  it("checks the block committed between the first height read and the envelope lookup", async () => {
    const r = await sentThenGone(null, () => {
      env.chain.envelopeOf = async () => {
        env.events!.emit(101, "Claimed", 9);
        return null;
      };
    });
    expect(r.intent.status).toBe("confirmed");
    expect(r.announced).toHaveLength(1);
  });

  it("waits for the RPC to recover before deciding what happened", async () => {
    const r = await sentThenGone("Claimed", () => { env.events!.down = true; });
    expect(r.intent.status).toBe("pending");
    expect(r.announced).toHaveLength(0);
    env.events!.down = false;
    await env.core.pollOnce();
    await env.core.pollOnce();
    expect(r.announced).toHaveLength(1);
  });

  it("looks at the newest blocks first on a busy chain", async () => {
    const r = await sentThenGone(null, () => {
      for (let h = 1; h <= 2000; h++) env.events!.emit(h, "Claimed", 999);
      env.events!.emit(2000, "Claimed", 9);
    });
    expect(r.intent.status).toBe("confirmed");
    expect(env.events!.calls.length).toBeLessThanOrEqual(21);
  });

  it("continues a busy first lookup across passes without announcing an unverified transfer", async () => {
    const r = await sentThenGone("Claimed", () => {
      for (let h = 1; h <= 500; h++) env.events!.emit(h, "Claimed", 999);
    });
    expect(r.intent.status).toBe("pending");
    expect(r.announced).toHaveLength(0);
    expect(env.events!.calls.length).toBeLessThanOrEqual(300);
    await env.core.pollOnce();
    await env.core.pollOnce();
    expect(r.announced).toHaveLength(1);
  });

  it("Claimed → confirmed and announced as delivered (no Claim button)", async () => {
    const { intent, announced, dms } = await sentThenGone("Claimed");
    expect(intent).toMatchObject({ status: "confirmed", direct: true, envelopeId: 9 });
    expect(announced).toHaveLength(1);
    expect(announced[0]!.direct).toBe(true);
    expect(intent.fate).toBeNull(); // nothing left to track
    expect(dms).toEqual([["222", "✓ 5 GNOT arrived at g1z2pl…sjsg.\n\nWant to pass it on? Use `/flick` in a server with Flick."]]);
  });

  it.each(["Cancelled", "Refunded", null] as const)("%s (or no event found) → not announced", async (event) => {
    const { intent, announced } = await sentThenGone(event);
    expect(intent.status).toBe("mismatch");
    expect(announced).toHaveLength(0);
  });

  it("without an event reader it stays unannounced", async () => {
    env = makeCore({ events: false });
    const rec = recorder();
    env.core.registerAnnouncer("discord", rec.a);
    const intent = await newIntent();
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    env.chain.intents.set(`${ADDR_ALICE}/${intent.id}`, { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 9, direct: false, at: 1 });
    await env.core.pollOnce();
    expect(env.store.getIntent(intent.id)!.status).toBe("mismatch");
    expect(rec.announced).toHaveLength(0);
  });
});

describe("the sender's confirm message", () => {
  function closer() {
    const closed: [string, string, string][] = [];
    const rec = recorder();
    rec.a.closeConfirm = async (i, ref, state) => void closed.push([i.id, ref, state]);
    return { ...rec, closed };
  }

  it("closes every distinct Telegram handoff even if one copy was deleted", async () => {
    env = makeCore();
    const rec = closer();
    const edited: string[] = [];
    rec.a.closeConfirm = async (_i, ref) => {
      edited.push(ref);
      if (ref === "deleted") throw new Error("message unavailable");
    };
    env.core.registerAnnouncer("telegram", rec.a);
    const intent = await newIntent({ platform: "telegram" });
    for (const ref of ["first", "deleted", "last", "last"]) env.core.setConfirmRef(intent.id, ref);
    env.clock.t += 901_000;
    await env.core.pollOnce();
    await flush();
    expect(edited).toEqual(["first", "deleted", "last"]);
  });

  it("ignores a stale expiry read after a concurrent check confirmed the payment", async () => {
    env = makeCore();
    const rec = closer();
    env.core.registerAnnouncer("discord", rec.a);
    const { id } = await newIntent();
    await env.core.setSender(id, { address: ADDR_ALICE });
    env.core.setConfirmRef(id, "ref");
    const pending = env.store.getIntent(id)!;
    const older = env.core.refreshIntent(pending);
    env.clock.t += 901_000;
    env.store.markConfirmed(id, { chainAmount: pending.amount, envelopeId: 0, direct: true, at: nowSec() });
    expect(await older).toBe("confirmed");
    await env.core.announceConfirmed();
    await flush();
    expect(rec.closed).toEqual([[id, "ref", "done"]]);
  });

  it("keeps a slow expiry edit from overwriting a late success", async () => {
    env = makeCore();
    const rec = closer();
    const edits: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    rec.a.closeConfirm = async (_i, _ref, state) => {
      if (state === "expired") await slow;
      edits.push(state);
    };
    env.core.registerAnnouncer("discord", rec.a);
    const { id } = await newIntent();
    await env.core.setSender(id, { address: ADDR_ALICE });
    env.core.setConfirmRef(id, "ref");
    env.clock.t += 901_000;
    await env.core.pollOnce();
    env.chain.intents.set(`${ADDR_ALICE}/${id}`, { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 0, direct: true, at: nowSec() });
    env.clock.t += 61_000;
    await env.core.pollOnce();
    release();
    await flush();
    expect(edits).toEqual(["expired", "done"]);
  });

  it("becomes “✓ Sent” once announced", async () => {
    env = makeCore();
    const rec = closer();
    env.core.registerAnnouncer("discord", rec.a);
    const intent = await newIntent();
    env.core.setConfirmRef(intent.id, "ref-1");
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    env.chain.intents.set(`${ADDR_ALICE}/${intent.id}`, { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 0, direct: true, at: 1 });
    await env.core.pollOnce();
    await flush();
    expect(rec.closed).toEqual([[intent.id, "ref-1", "done"]]);
    await env.core.pollOnce();
    expect(rec.closed).toHaveLength(1); // once
  });

  it("becomes “expired” when nobody confirmed in time", async () => {
    env = makeCore();
    const rec = closer();
    env.core.registerAnnouncer("discord", rec.a);
    const intent = await newIntent();
    env.core.setConfirmRef(intent.id, "ref-2");
    env.clock.t += 901_000;
    await env.core.pollOnce();
    await flush();
    expect(rec.closed).toEqual([[intent.id, "ref-2", "expired"]]);
  });

  it("no ref (e.g. after a restart): nothing to edit", async () => {
    env = makeCore();
    const rec = closer();
    env.core.registerAnnouncer("discord", rec.a);
    await newIntent();
    env.clock.t += 901_000;
    await env.core.pollOnce();
    expect(rec.closed).toHaveLength(0);
  });
});

describe("an announcement that can't be posted", () => {
  it("after the last attempt, the sender is told privately and their confirm message closed", async () => {
    env = makeCore();
    const rec = recorder();
    const closed: string[] = [];
    rec.a.announce = async () => {
      throw new Error("Missing Access");
    };
    rec.a.closeConfirm = async (_i, _r, state) => void closed.push(state);
    env.core.registerAnnouncer("discord", rec.a);
    const intent = await newIntent();
    env.core.setConfirmRef(intent.id, "ref");
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    env.chain.envelopes.set(4, envelope({ id: 4, kind: "handle", key: "discord:222", amount: 5_000_000 }));
    env.chain.intents.set(`${ADDR_ALICE}/${intent.id}`, { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 4, direct: false, at: 1 });
    await env.core.pollOnce();
    await env.core.pollOnce();
    expect(rec.dms).toHaveLength(0); // still retrying
    await env.core.pollOnce();
    await flush();
    expect(rec.dms).toEqual([
      ["111", "You sent 5 GNOT to Bob. I couldn’t post in the chat. Ask the recipient to use /claim."],
    ]);
    expect(closed).toEqual(["done"]);
  });
});

describe("expiry nudge language", () => {
  it("sends an English reminder to a new recipient", async () => {
    env = makeCore();
    const rec = recorder();
    env.core.registerAnnouncer("discord", rec.a);
    const intent = await newIntent();
    await env.core.setSender(intent.id, { address: ADDR_ALICE });
    env.chain.envelopes.set(4, envelope({ id: 4, kind: "handle", key: "discord:222", amount: 5_000_000, expires: nowSec() + 50 * 60 }));
    env.chain.intents.set(`${ADDR_ALICE}/${intent.id}`, { sender: ADDR_ALICE, handle: "discord:222", amount: 5_000_000, envelope: 4, direct: false, at: 1 });
    await env.core.pollOnce();
    await env.core.trackAnnounced();
    expect(rec.dms).toEqual([
      ["222", "5 GNOT is waiting for you. Use /claim within about 1 hour. After that, the sender can get a refund."],
    ]);
  });
});

describe("network-specific bot URLs", () => {
  for (const platform of ["discord", "telegram"] as const) {
    it.each([["gnoland-1", "/mainnet"], ["onyx-1", ""]])(`${platform} actions on %s`, async (chainId, prefix) => {
      env = makeCore({ chainId });
      const base = WEB + prefix;
      const handle = platform + ":222";
      expect(env.core.webUrl).toBe(WEB);
      expect(env.core.confirmUrl("abc")).toBe(base + "/confirm#i=abc");
      const bind = new URL(env.core.bindLink(platform, "222")!);
      expect(bind.origin + bind.pathname).toBe(base + "/link");
      expect(bind.search).toBe("");
      expect(bind.hash).toMatch(/^#t=.+&p=/);
      expect(env.core.rebindUrl(handle)).toBe(base + "/link#rebind=" + encodeURIComponent(handle));
      env.chain.bindings.set(handle, ADDR_BOB);
      const request = await env.core.requestLink(platform, "222", "5", "lunch");
      if (!request.ok) throw new Error(request.error);
      expect(new URL(request.url).pathname).toBe(prefix + "/pay");
    });
  }
});
