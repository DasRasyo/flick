import { describe, expect, it, vi } from "vitest";
import { Keeper } from "../src/keeper.js";
import { FundsMonitor } from "../src/health.js";
import type { Logger } from "../src/log.js";
import { BusyError } from "../src/util/queue.js";
import { ADDR_BOB, envelope, FakeChain, FakeTx, wireClaimPending } from "./fakes.js";

function captureLog() {
  const lines: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  const mk = (): Logger => ({
    debug: (msg, fields) => void lines.push({ level: "debug", msg, fields }),
    info: (msg, fields) => void lines.push({ level: "info", msg, fields }),
    warn: (msg, fields) => void lines.push({ level: "warn", msg, fields }),
    error: (msg, fields) => void lines.push({ level: "error", msg, fields }),
    child: () => mk(),
  });
  return { log: mk(), lines };
}

describe("Keeper", () => {
  it("cancels the first tick too when stopped immediately", async () => {
    vi.useFakeTimers();
    try {
      const chain = new FakeChain();
      const keeper = new Keeper(chain, new FakeTx());
      keeper.start(60_000);
      keeper.stop();
      await vi.advanceTimersByTimeAsync(65_000);
      expect(chain.calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers only the unreadable handle and tries it on the next pass", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    const keeper = new Keeper(chain, tx);
    wireClaimPending(chain, tx);
    for (const id of [1, 2]) chain.envelopes.set(id, envelope({ id, kind: "handle", key: "discord:7", expired: true }));
    chain.envelopes.set(3, envelope({ id: 3, expired: true }));
    const read = vi.spyOn(chain, "addressOf").mockRejectedValueOnce(Error("timeout"));
    await expect(keeper.runOnce()).resolves.toMatchObject({ errors: 1, skipped: 2, refunded: 1 });
    expect(read).toHaveBeenCalledTimes(1);
    expect(tx.sends().map(c => c.args)).toEqual([["3"]]);
    chain.envelopes.delete(3);
    chain.bindings.set("discord:7", ADDR_BOB);
    await expect(keeper.runOnce()).resolves.toMatchObject({ errors: 0, refunded: 0, claimedHandles: 1 });
    expect(chain.envelopes.size).toBe(0);
  });

  it("skips the whole pass (no simulations) while the gas price is above the cap", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    tx.priceTooHigh = true;
    chain.envelopes.set(1, envelope({ id: 1, expired: true, fee: 20_000 }));
    chain.envelopes.set(2, envelope({ id: 2, expired: true, fee: 20_000 }));
    const stats = await new Keeper(chain, tx).runOnce();
    expect(tx.calls).toEqual([]);
    expect(stats).toMatchObject({ refunded: 0, errors: 0 });
  });

  it("refunds expired envelopes whose fee covers gas, skips the rest", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx(); // 10M gas → fee 11,500 ugnot
    chain.envelopes.set(1, envelope({ id: 1, expired: true, fee: 20_000 }));
    chain.envelopes.set(2, envelope({ id: 2, expired: false }));
    chain.envelopes.set(3, envelope({ id: 3, expired: true, fee: 1_000 })); // not worth it
    const stats = await new Keeper(chain, tx).runOnce();
    expect(tx.sends().map((c) => [c.func, c.args])).toEqual([["Refund", ["1"]]]);
    expect(stats).toMatchObject({ scanned: 3, refunded: 1, skipped: 1, errors: 0 });
  });

  it("delivers to bound handles instead of refunding, in batches of 5, and reports deliveries", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    wireClaimPending(chain, tx);
    chain.bindings.set("discord:7", ADDR_BOB);
    for (let i = 1; i <= 12; i++) chain.envelopes.set(i, envelope({ id: i, kind: "handle", key: "discord:7", expired: i === 1 }));
    chain.envelopes.set(26, envelope({ id: 26, kind: "handle", key: "discord:8", expired: true }));
    const delivered: [string, number][] = [];
    const stats = await new Keeper(chain, tx, undefined, { onDelivered: (h, n) => void delivered.push([h, n]) }).runOnce();
    const sends = tx.sends().map((c) => [c.func, c.args]);
    expect(sends).toEqual([
      ["ClaimPending", ["discord:7", "5"]],
      ["ClaimPending", ["discord:7", "5"]],
      ["ClaimPending", ["discord:7", "5"]],
      ["Refund", ["26"]],
    ]);
    expect(stats.claimedHandles).toBe(3);
    expect(delivered).toEqual([["discord:7", 12_000_000]]);
    expect(tx.sends().every((c) => c.opts?.background === true)).toBe(true);
  });

  it("halves the ClaimPending batch when the simulation runs out of gas", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    wireClaimPending(chain, tx);
    chain.bindings.set("discord:7", ADDR_BOB);
    for (let i = 1; i <= 3; i++) chain.envelopes.set(i, envelope({ id: i, kind: "handle", key: "discord:7" }));
    tx.simulateError = (f, args) => (f === "ClaimPending" && Number(args[1]) > 1 ? "out of gas in location: ..." : null);
    const stats = await new Keeper(chain, tx).runOnce();
    const sims = tx.calls.filter((c) => c.kind === "simulate").map((c) => c.args[1]);
    expect(sims.slice(0, 3)).toEqual(["5", "2", "1"]);
    expect(tx.sends().map((c) => c.args)).toEqual([["discord:7", "1"], ["discord:7", "1"], ["discord:7", "1"]]);
    expect(stats).toMatchObject({ claimedHandles: 3, errors: 0 });
  });

  it("skips (and logs) ClaimPending whose relay fees do not cover gas", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx(); // fee 11,500 ugnot per call
    wireClaimPending(chain, tx);
    chain.bindings.set("discord:7", ADDR_BOB);
    chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: "discord:7", fee: 5_000 }));
    const { log, lines } = captureLog();
    const stats = await new Keeper(chain, tx, log).runOnce();
    expect(tx.sends()).toHaveLength(0);
    expect(stats).toMatchObject({ skipped: 1, claimedHandles: 0 });
    expect(lines.some((l) => /do not cover gas/.test(l.msg))).toBe(true);
  });

  it("logs ClaimPending simulation failures instead of hiding them", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    chain.bindings.set("discord:7", ADDR_BOB);
    chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: "discord:7" }));
    tx.simulateError = (f) => (f === "ClaimPending" ? "something odd" : null);
    const { log, lines } = captureLog();
    const stats = await new Keeper(chain, tx, log).runOnce();
    expect(stats.errors).toBe(1);
    expect(lines).toContainEqual(expect.objectContaining({ level: "warn", msg: "ClaimPending simulation failed" }));
  });

  it("warns on every pass while a gas balance is low", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    const funds = new FundsMonitor(tx, async (a) => (a === ADDR_BOB ? 0n : a.startsWith("g1uw6") ? 100n : 10_000_000n), 500_000n);
    const { log, lines } = captureLog();
    const k = new Keeper(chain, tx, log, { funds });
    await k.runOnce();
    await k.runOnce();
    const warns = lines.filter((l) => l.msg.startsWith("gas balance low"));
    expect(warns).toHaveLength(2);
    expect(warns[0]!.fields).toMatchObject({ role: "relayer", balance: 100, min: 500_000 });
  });

  it("does not report keys as low while their balance can't be read (chain unreachable)", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    const funds = new FundsMonitor(tx, async () => {
      throw new Error("rpc unreachable: fetch failed");
    }, 500_000n);
    const { log, lines } = captureLog();
    await new Keeper(chain, tx, log, { funds }).runOnce();
    expect(lines.filter((l) => l.msg.startsWith("gas balance low"))).toHaveLength(0);
    expect(lines).toContainEqual(expect.objectContaining({ level: "debug", msg: "gas balance unknown (chain unreachable?)" }));
  });

  it("treats a full transaction queue as a skip", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    tx.throwError = () => new BusyError();
    chain.envelopes.set(1, envelope({ id: 1, expired: true }));
    const stats = await new Keeper(chain, tx).runOnce();
    expect(stats).toMatchObject({ skipped: 1, errors: 0 });
  });

  it("pages through more than 50 envelopes", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    for (let i = 1; i <= 120; i++) chain.envelopes.set(i, envelope({ id: i, expired: i === 120 }));
    const stats = await new Keeper(chain, tx).runOnce();
    expect(stats.scanned).toBe(120);
    expect(chain.calls.filter((c) => c === "openEnvelopes")).toHaveLength(3);
    expect(tx.sends().map((c) => c.args)).toEqual([["120"]]);
  });

  it("treats a failed simulation (someone else was first) as a skip", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    tx.simulateError = () => "no such envelope";
    chain.envelopes.set(1, envelope({ id: 1, expired: true }));
    const stats = await new Keeper(chain, tx).runOnce();
    expect(stats).toMatchObject({ refunded: 0, skipped: 1, errors: 0 });
    expect(tx.sends()).toHaveLength(0);
  });

  it("counts a transient simulation failure (not a VM panic) as an error, not a skip", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    tx.simulateTransient = () => "connection refused";
    chain.envelopes.set(1, envelope({ id: 1, expired: true }));
    const stats = await new Keeper(chain, tx).runOnce();
    expect(stats).toMatchObject({ refunded: 0, skipped: 0, errors: 1 });
  });

  it("refunds EXPIRED envelopes of a bound handle when delivery is capped; keeps waiting ones", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    wireClaimPending(chain, tx);
    chain.bindings.set("discord:7", ADDR_BOB);
    chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: "discord:7", expired: true }));
    chain.envelopes.set(2, envelope({ id: 2, kind: "handle", key: "discord:7" }));
    tx.simulateError = (f) => (f === "ClaimPending" ? "daily bind cap reached (per-binding or overall limit for recently linked handles); try again later" : null);
    const stats = await new Keeper(chain, tx).runOnce();
    expect(tx.sends().map((c) => [c.func, c.args])).toEqual([["Refund", ["1"]]]);
    expect(tx.sends("Refund")[0]!.opts).toMatchObject({ maxFee: 20_000n });
    expect(stats).toMatchObject({ capped: 1, refunded: 1, errors: 0 });
  });

  it("refunds EXPIRED envelopes of a bound handle when delivery is unprofitable", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx(); // 10M gas: ClaimPending needs ≥ 10,500 in fees
    wireClaimPending(chain, tx);
    chain.bindings.set("discord:7", ADDR_BOB);
    chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: "discord:7", expired: true, fee: 5_000 }));
    // Refund simulates cheaper than delivery here.
    tx.simulate = (async (role, func, args, opts) => {
      tx.calls.push({ role, func, args, kind: "simulate", opts });
      return { gasUsed: func === "Refund" ? 4_000_000 : 10_000_000, returned: tx.returned(func, args) };
    }) as FakeTx["simulate"];
    const stats = await new Keeper(chain, tx).runOnce();
    expect(tx.sends().map((c) => [c.func, c.args])).toEqual([["Refund", ["1"]]]);
    expect(stats).toMatchObject({ refunded: 1 });
  });

  it("does not refund an expired bound-handle envelope that was delivered, nor link envelopes twice", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    wireClaimPending(chain, tx);
    chain.bindings.set("discord:7", ADDR_BOB);
    chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: "discord:7", expired: true }));
    chain.envelopes.set(2, envelope({ id: 2, expired: true })); // link
    await new Keeper(chain, tx).runOnce();
    expect(tx.sends().map((c) => [c.func, c.args])).toEqual([
      ["ClaimPending", ["discord:7", "5"]],
      ["Refund", ["2"]],
    ]);
    expect(tx.sends("ClaimPending")[0]!.opts).toMatchObject({ maxFee: 20_000n }); // capped at the fees it earns
  });

  it("treats the daily bind cap as retry-later, and delivers on a later pass", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    wireClaimPending(chain, tx);
    chain.bindings.set("discord:7", ADDR_BOB);
    chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: "discord:7" }));
    tx.simulateError = (f) => (f === "ClaimPending" ? "daily bind cap reached (per-binding or overall limit for recently linked handles); try again later" : null);
    const k = new Keeper(chain, tx);
    expect(await k.runOnce()).toMatchObject({ capped: 1, skipped: 1, errors: 0, claimedHandles: 0 });
    expect(await k.runOnce()).toMatchObject({ capped: 1 }); // retried every pass
    tx.simulateError = () => null; // the daily window reset
    expect(await k.runOnce()).toMatchObject({ capped: 0, claimedHandles: 1 });
    expect(chain.envelopes.size).toBe(0);
  });

  it("counts broadcast errors and keeps going", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    tx.broadcastError = (_f, args) => (args[0] === "1" ? "boom" : null);
    chain.envelopes.set(1, envelope({ id: 1, expired: true }));
    chain.envelopes.set(2, envelope({ id: 2, expired: true }));
    const stats = await new Keeper(chain, tx).runOnce();
    expect(stats).toMatchObject({ refunded: 1, errors: 1 });
  });

  it("does not run twice at once", async () => {
    const chain = new FakeChain();
    const k = new Keeper(chain, new FakeTx());
    const [a, b] = await Promise.all([k.runOnce(), k.runOnce()]);
    expect(chain.calls.filter((c) => c === "openEnvelopes")).toHaveLength(1);
    expect(a.scanned + b.scanned).toBe(0);
  });
});

describe("Keeper rotating cursor", () => {
  it("continues where a pass stopped at 10,000 envelopes, then starts again from 0", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx(); // fee 11,500 per call
    const N = 10_050;
    const all = Array.from({ length: N }, (_, i) => envelope({ id: i + 1, expired: false }));
    all[N - 1] = envelope({ id: N, expired: true, fee: 20_000 }); // only the last one is refundable
    const starts: number[] = [];
    let refunded = false;
    // Ids are 1..N in order, so a page is a plain slice (fast; FakeChain would sort 10k items per page).
    chain.openEnvelopes = async (afterId: number, max: number) => {
      starts.push(afterId);
      return all.slice(afterId, afterId + max).filter((e) => !(refunded && e.id === N));
    };
    tx.onSend = (f, a) => {
      if (f === "Refund" && a[0] === String(N)) refunded = true;
    };
    const keeper = new Keeper(chain, tx);

    // Pass 1: 200 pages × 50 = 10,000 envelopes, the last one not reached.
    let stats = await keeper.runOnce();
    expect(stats.scanned).toBe(10_000);
    expect(starts[0]).toBe(0);
    expect(tx.sends()).toHaveLength(0);

    // Pass 2: starts after envelope 10,000 and reaches the rest.
    starts.length = 0;
    stats = await keeper.runOnce();
    expect(starts[0]).toBe(10_000);
    expect(stats).toMatchObject({ scanned: 50, refunded: 1 });
    expect(tx.sends().map((c) => [c.func, c.args])).toEqual([["Refund", [String(N)]]]);

    // Pass 3: that pass was complete, so it starts again from 0.
    starts.length = 0;
    await keeper.runOnce();
    expect(starts[0]).toBe(0);
  });
});
