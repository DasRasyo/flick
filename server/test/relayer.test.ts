import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ApiError } from "../src/errors.js";
import { parseClaimBody, Relayer } from "../src/relayer.js";
import { claimMessage } from "../src/util/claim.js";
import { realmAddress } from "../src/chain/address.js";
import { BusyError } from "../src/util/queue.js";
import { ADDR_ALICE, ADDR_ATTESTER, ADDR_BOB, ADDR_RELAYER, envelope, FakeChain, FakeTx } from "./fakes.js";

function linkKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubHex = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { pubHex, privateKey };
}
const SIG = "ab".repeat(64);

describe("parseClaimBody", () => {
  it("accepts a valid body (id as number or string)", () => {
    expect(parseClaimBody({ id: 5, to: ADDR_BOB, sig: SIG })).toEqual({ id: 5, to: ADDR_BOB, sig: SIG });
    expect(parseClaimBody({ id: "5", to: ADDR_BOB, sig: SIG }).id).toBe(5);
  });
  it.each([
    [null, "bad_body"],
    [[], "bad_body"],
    ["str", "bad_body"],
    [{ id: 5, to: ADDR_BOB, sig: SIG, extra: 1 }, "bad_body"],
    [{ id: 0, to: ADDR_BOB, sig: SIG }, "bad_id"],
    [{ id: -1, to: ADDR_BOB, sig: SIG }, "bad_id"],
    [{ id: 1.5, to: ADDR_BOB, sig: SIG }, "bad_id"],
    [{ id: "05", to: ADDR_BOB, sig: SIG }, "bad_id"],
    [{ id: "99999999999999999999", to: ADDR_BOB, sig: SIG }, "bad_id"],
    [{ id: "9007199254740993", to: ADDR_BOB, sig: SIG }, "bad_id"],
    [{ to: ADDR_BOB, sig: SIG }, "bad_id"],
    [{ id: 5, to: "g1notanaddress", sig: SIG }, "bad_address"],
    [{ id: 5, to: ADDR_BOB.toUpperCase(), sig: SIG }, "bad_address"],
    [{ id: 5, to: ADDR_BOB, sig: SIG.toUpperCase() }, "bad_signature"],
    [{ id: 5, to: ADDR_BOB, sig: SIG.slice(2) }, "bad_signature"],
    [{ id: 5, to: ADDR_BOB, sig: 7 }, "bad_signature"],
  ])("rejects %j", (body, code) => {
    try {
      parseClaimBody(body);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).code).toBe(code);
      expect((e as ApiError).status).toBe(400);
    }
  });
});

describe("Relayer.claim", () => {
  const setup = () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    const k = linkKey();
    chain.envelopes.set(9, envelope({ id: 9, key: k.pubHex }));
    const clock = { t: 1_000_000 };
    const relayer = new Relayer(chain, tx, "dev", "gno.land/r/test/flick", { now: () => clock.t });
    const sigFor = (id: number, to: string, chainId = "dev") =>
      sign(null, Buffer.from(claimMessage(chainId, "gno.land/r/test/flick", id, k.pubHex, to)), k.privateKey).toString("hex");
    return { chain, tx, relayer, sigFor, clock };
  };

  it("verifies locally then calls ClaimLink with the relayer key", async () => {
    const { tx, relayer, sigFor } = setup();
    const sig = sigFor(9, ADDR_BOB);
    const r = await relayer.claim({ id: 9, to: ADDR_BOB, sig });
    expect(r.txHash).toMatch(/^HASH/);
    expect(tx.sends().map(({ role, func, args }) => ({ role, func, args }))).toEqual([{ role: "relayer", func: "ClaimLink", args: ["9", ADDR_BOB, sig] }]);
    // Simulated exactly once (the simulation is reused for the broadcast).
    expect(tx.calls.filter((c) => c.kind === "simulate")).toHaveLength(1);
  });

  it("refuses the realm's own address without touching gnokey", async () => {
    const { tx, relayer, sigFor } = setup();
    const self = realmAddress("gno.land/r/test/flick");
    expect(relayer.realmAddr).toBe(self);
    await expect(relayer.claim({ id: 9, to: self, sig: sigFor(9, self) })).rejects.toMatchObject({ status: 400, code: "bad_address" });
    expect(tx.calls).toHaveLength(0);
  });

  it("caches a refused simulation per (id, to) for 5 minutes", async () => {
    const { tx, relayer, sigFor, clock } = setup();
    tx.simulateError = () => "some realm panic";
    const sig = sigFor(9, ADDR_BOB);
    for (let i = 0; i < 3; i++) {
      await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 409, code: "claim_rejected" });
    }
    expect(tx.calls.filter((c) => c.kind === "simulate")).toHaveLength(1);
    clock.t += 5 * 60_000;
    tx.simulateError = () => null;
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it("allows one claim per envelope in flight", async () => {
    const { tx, relayer, sigFor } = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = tx.simulate.bind(tx);
    tx.simulate = async (...a) => {
      await gate;
      return orig(...a);
    };
    const sig = sigFor(9, ADDR_BOB);
    const first = relayer.claim({ id: 9, to: ADDR_BOB, sig });
    await new Promise((r) => setTimeout(r, 5));
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 409, code: "claim_in_progress" });
    release();
    await expect(first).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it("refuses when the gas fee exceeds the envelope's relay fee", async () => {
    const { chain, tx, relayer, sigFor } = setup();
    chain.envelopes.get(9)!.fee = 1_000; // gas fee is ≥ 10,500
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({
      status: 409,
      code: "fee_too_low",
    });
    expect(tx.sends()).toHaveLength(0);
  });

  it("checks profit at simulated gas × 1.05 and caps the broadcast fee at the relay fee", async () => {
    const { chain, tx, relayer, sigFor } = setup();
    tx.gasUsed = 13_000_000; // ×1.15 = 14,950 ugnot; ×1.05 = 13,650 ugnot
    chain.envelopes.get(9)!.fee = 14_000;
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).resolves.toMatchObject({ txHash: expect.any(String) });
    const s = tx.sends("ClaimLink")[0]!;
    expect(s.opts).toMatchObject({ maxFee: 14_000n });
    expect(s).toMatchObject({ gasWanted: 14_000_000, fee: 14_000n });
  });

  it("refuses (fee_too_low) when the relay fee is below simulated gas × 1.05", async () => {
    const { chain, tx, relayer, sigFor } = setup();
    tx.gasUsed = 13_000_000;
    chain.envelopes.get(9)!.fee = 13_649;
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({ status: 409, code: "fee_too_low" });
    expect(tx.sends()).toHaveLength(0);
  });

  it("maps a gas price rise between check and broadcast (FeeCapError) to fee_too_low", async () => {
    const { chain, tx, relayer, sigFor } = setup();
    tx.gasUsed = 13_000_000;
    chain.envelopes.get(9)!.fee = 14_000;
    tx.sendPrice = { amount: 2n, gas: 1000n };
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({ status: 409, code: "fee_too_low" });
    expect(tx.sends()).toHaveLength(0);
  });

  it("maps an unfunded relayer to 503 relay_unfunded (not cached)", async () => {
    const { tx, relayer, sigFor } = setup();
    tx.simulateError = () => "insufficient funds to pay for fees; 10ugnot < 62500ugnot";
    const sig = sigFor(9, ADDR_BOB);
    const err = await relayer.claim({ id: 9, to: ADDR_BOB, sig }).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: "relay_unfunded" });
    expect(err.message).toBe("The relay is out of gas money for a moment. Your GNOT is safe in the Flick; try again later.");
    tx.simulateError = () => null;
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).resolves.toBeTruthy();
  });

  it("maps a full queue to 503 busy", async () => {
    const { tx, relayer, sigFor } = setup();
    tx.throwError = () => new BusyError();
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({ status: 503, code: "busy" });
  });

  it("rejects a signature for another recipient, envelope or chain without any tx", async () => {
    const { tx, relayer, sigFor } = setup();
    const other = "g1q9t0mfd326xjwvwky6gu4u7vp23mswm6nnmjpd";
    for (const sig of [sigFor(9, other), sigFor(8, ADDR_BOB), sigFor(9, ADDR_BOB, "gnoland-1")]) {
      await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 400, code: "bad_signature" });
    }
    expect(tx.calls).toHaveLength(0);
  });

  it("404s for missing or handle envelopes", async () => {
    const { chain, relayer, sigFor } = setup();
    await expect(relayer.claim({ id: 10, to: ADDR_BOB, sig: SIG })).rejects.toMatchObject({ status: 404 });
    chain.envelopes.set(11, envelope({ id: 11, kind: "handle", key: "discord:1" }));
    await expect(relayer.claim({ id: 11, to: ADDR_BOB, sig: sigFor(11, ADDR_BOB) })).rejects.toMatchObject({ status: 404 });
  });

  it("maps a refused simulation to 409 with the realm's reason", async () => {
    const { tx, relayer, sigFor } = setup();
    tx.simulateError = () => "recipient cannot be this realm";
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({
      status: 409,
      code: "claim_rejected",
    });
    expect(tx.sends()).toHaveLength(0);
  });

  it("maps broadcast failures (not a VM panic) to 503 claim_pending (it may still land), not cached", async () => {
    const { tx, relayer, sigFor } = setup();
    tx.broadcastError = () => "timeout";
    const sig = sigFor(9, ADDR_BOB);
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 503, code: "claim_pending" });
    tx.broadcastError = () => null;
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it.each([
    "Error: post http://10.0.0.5:26657: dial tcp: connection refused",
    "resource temporarily unavailable (keybase locked)",
    "Command failed: gnokey maketx call ... (timeout)",
  ])("maps a transient simulation failure to 503 and never caches it or leaks it: %s", async (raw) => {
    const { tx, relayer, sigFor } = setup();
    tx.simulateTransient = () => raw;
    const sig = sigFor(9, ADDR_BOB);
    const err = await relayer.claim({ id: 9, to: ADDR_BOB, sig }).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: "chain_unavailable" });
    expect(err.message).not.toContain("http");
    expect(err.message).not.toContain("gnokey");
    tx.simulateTransient = () => null;
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it("caches fee_too_low for 30 s only", async () => {
    const { chain, tx, relayer, sigFor, clock } = setup();
    chain.envelopes.get(9)!.fee = 1_000;
    const sig = sigFor(9, ADDR_BOB);
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ code: "fee_too_low" });
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ code: "fee_too_low" });
    expect(tx.calls.filter((c) => c.kind === "simulate")).toHaveLength(1);
    clock.t += 30_000;
    chain.envelopes.get(9)!.fee = 20_000;
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it("caches fee_too_low per envelope id: a different `to` does not trigger a new simulation", async () => {
    const { chain, tx, relayer, sigFor, clock } = setup();
    chain.envelopes.get(9)!.fee = 1_000;
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({ code: "fee_too_low" });
    for (const to of [ADDR_ALICE, ADDR_RELAYER, ADDR_ATTESTER]) {
      await expect(relayer.claim({ id: 9, to, sig: sigFor(9, to) })).rejects.toMatchObject({ status: 409, code: "fee_too_low" });
    }
    expect(tx.calls.filter((c) => c.kind === "simulate")).toHaveLength(1);
    // A bad signature is still checked first (the cache is not an oracle for strangers).
    await expect(relayer.claim({ id: 9, to: ADDR_ALICE, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({ code: "bad_signature" });
    // Another envelope is not affected.
    chain.envelopes.set(10, envelope({ id: 10, key: chain.envelopes.get(9)!.key }));
    await expect(relayer.claim({ id: 10, to: ADDR_ALICE, sig: sigFor(10, ADDR_ALICE) })).resolves.toMatchObject({ txHash: expect.any(String) });
    clock.t += 30_000;
    chain.envelopes.get(9)!.fee = 20_000;
    await expect(relayer.claim({ id: 9, to: ADDR_ALICE, sig: sigFor(9, ADDR_ALICE) })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it("claim_pending: a broadcast failure without a VM panic says so, keeps no lock and is not cached", async () => {
    const { tx, relayer, sigFor } = setup();
    tx.broadcastError = () => "context deadline exceeded";
    const sig = sigFor(9, ADDR_BOB);
    const err = await relayer.claim({ id: 9, to: ADDR_BOB, sig }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 503, code: "claim_pending" });
    expect(err.message).not.toContain("deadline");
    // Not claim_in_progress, not a cached failure: the next attempt simulates again.
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ code: "claim_pending" });
    expect(tx.calls.filter((c) => c.kind === "simulate")).toHaveLength(2);
  });

  it.each([
    "out of gas in location: ReadFlat",
    "signature verification failed; verify correct account sequence",
    "Error: post http://10.0.0.5:26657: dial tcp: connection refused",
  ])("a clear broadcast failure (%s) with the envelope still there is 503 chain_unavailable (self-submit), not claim_pending", async (raw) => {
    const { tx, relayer, sigFor } = setup();
    tx.broadcastError = () => raw;
    const err = await relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) }).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: "chain_unavailable" });
    expect(err.message).not.toContain("http");
  });

  it("a clear broadcast failure with the envelope gone meanwhile is 404 not_found", async () => {
    const { chain, tx, relayer, sigFor } = setup();
    tx.broadcastError = () => {
      chain.envelopes.delete(9); // someone else's claim landed first
      return "out of gas";
    };
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("a clear broadcast failure whose envelope lookup fails is 503 chain_unavailable", async () => {
    const { chain, tx, relayer, sigFor } = setup();
    let reads = 0;
    const orig = chain.envelopeOf.bind(chain);
    chain.envelopeOf = async (id: number) => {
      if (++reads > 1) throw new Error("rpc down");
      return orig(id);
    };
    tx.broadcastError = () => "out of gas";
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({ status: 503, code: "chain_unavailable" });
  });

  it("deadline while still queued for the simulation: 503 busy, the job is dropped (never runs late), lock held until then", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    const k = linkKey();
    chain.envelopes.set(9, envelope({ id: 9, key: k.pubHex }));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    tx.wait = async (kind) => {
      if (kind === "simulate") await gate;
    };
    const relayer = new Relayer(chain, tx, "dev", "gno.land/r/test/flick", { deadlineMs: 20 });
    const sig = sign(null, Buffer.from(claimMessage("dev", "gno.land/r/test/flick", 9, k.pubHex, ADDR_BOB)), k.privateKey).toString("hex");
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 503, code: "busy" });
    // The first attempt is still queued: a second one is told to wait, not run twice.
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 409, code: "claim_in_progress" });
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(tx.calls).toHaveLength(0); // dropped when its turn came
    tx.wait = async () => {};
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  const deadlineSetup = (deadlineMs = 20) => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    const k = linkKey();
    chain.envelopes.set(9, envelope({ id: 9, key: k.pubHex }));
    const relayer = new Relayer(chain, tx, "dev", "gno.land/r/test/flick", { deadlineMs });
    const sig = sign(null, Buffer.from(claimMessage("dev", "gno.land/r/test/flick", 9, k.pubHex, ADDR_BOB)), k.privateKey).toString("hex");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    return { chain, tx, relayer, sig, gate, release };
  };

  it("deadline while the broadcast job runs: 503 claim_pending, lock held until it ends, its outcome then ignored", async () => {
    const { tx, relayer, sig, gate, release } = deadlineSetup();
    tx.running = async (kind) => {
      if (kind === "send") await gate; // started (onStart called), slow to answer
    };
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 503, code: "claim_pending" });
    // Still broadcasting: a second claim must not send it twice.
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 409, code: "claim_in_progress" });
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(tx.sends()).toHaveLength(1); // it ran to the end, never dropped
    tx.running = async () => {};
    // Lock released once the broadcast ended.
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it("deadline while the send is still queued (simulation done): 503 busy, the send is dropped, nothing broadcast", async () => {
    const { tx, relayer, sig, gate, release } = deadlineSetup();
    tx.wait = async (kind) => {
      if (kind === "send") await gate;
    };
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 503, code: "busy" });
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(tx.sends()).toHaveLength(0);
    expect(tx.calls.filter((c) => c.kind === "simulate")).toHaveLength(1);
  });

  it("deadline during the envelope lookup after a clear broadcast failure: 503 busy, not claim_pending", async () => {
    const { chain, tx, relayer, sig } = deadlineSetup();
    tx.broadcastError = () => "out of gas";
    const orig = chain.envelopeOf.bind(chain);
    let reads = 0;
    chain.envelopeOf = async (id: number) => {
      if (++reads > 1) await new Promise((r) => setTimeout(r, 40));
      return orig(id);
    };
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 503, code: "busy" });
  });

  it("the deadline counts from arrival: slow chain reads before the lock answer busy and queue nothing", async () => {
    const { chain, tx, relayer, sig } = deadlineSetup();
    const orig = chain.envelopeOf.bind(chain);
    chain.envelopeOf = async (id: number) => {
      await new Promise((r) => setTimeout(r, 40));
      return orig(id);
    };
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ status: 503, code: "busy" });
    await new Promise((r) => setTimeout(r, 50));
    expect(tx.calls).toHaveLength(0);
    // No lock was left behind.
    chain.envelopeOf = orig;
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it("a slow but successful claim within the deadline still succeeds", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    const k = linkKey();
    chain.envelopes.set(9, envelope({ id: 9, key: k.pubHex }));
    tx.wait = () => new Promise((r) => setTimeout(r, 5));
    const relayer = new Relayer(chain, tx, "dev", "gno.land/r/test/flick", { deadlineMs: 500 });
    const sig = sign(null, Buffer.from(claimMessage("dev", "gno.land/r/test/flick", 9, k.pubHex, ADDR_BOB)), k.privateKey).toString("hex");
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it.each([
    ["no such link envelope (already claimed, cancelled or refunded?)", "This link was already claimed, cancelled or refunded.", "gone"],
    ["invalid signature", "The signature does not match this link.", "bad_signature"],
    ["recipient cannot be this realm", "That address can't receive this Flick. Enter your own wallet address.", "bad_recipient"],
    ["something new at gno.land/r/x:12 http://internal:26657", "The chain refused this claim. Your GNOT is safe in the Flick.", "other"],
  ])("maps the realm panic %j to a friendly message", async (panic, msg, reason) => {
    const { tx, relayer, sigFor } = setup();
    tx.simulateError = () => panic;
    const err = await relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) }).catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: "claim_rejected", message: msg, reason });
  });

  it("maps a VM panic in gnokey's re-simulation at broadcast to claim_rejected", async () => {
    const { tx, relayer, sigFor } = setup();
    const orig = tx.send.bind(tx);
    tx.send = async () => {
      const { TxError } = await import("../src/chain/types.js");
      throw new TxError("ClaimLink broadcast failed", "broadcast", "no such link envelope (already claimed, cancelled or refunded?)", true);
    };
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({
      status: 409,
      code: "claim_rejected",
    });
    tx.send = orig;
  });

  it("refuses to pay an excessive gas price (503 gas_price_high)", async () => {
    const { tx, relayer, sigFor } = setup();
    tx.send = async () => {
      const { GasPriceTooHighError } = await import("../src/chain/types.js");
      throw new GasPriceTooHighError({ amount: 50n, gas: 1000n });
    };
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({
      status: 503,
      code: "gas_price_high",
    });
  });

  it("a spiked gas price answers 503 gas_price_high, not fee_too_low, and simulates nothing", async () => {
    const { tx, relayer, sigFor } = setup();
    tx.priceTooHigh = true;
    tx.price = { amount: 50n, gas: 1000n }; // the fee check alone would say fee_too_low
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).rejects.toMatchObject({
      status: 503,
      code: "gas_price_high",
    });
    expect(tx.calls).toEqual([]);
    // Not remembered: once the price is back to normal the claim goes through.
    tx.priceTooHigh = false;
    tx.price = { amount: 1n, gas: 1000n };
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).resolves.toMatchObject({ txHash: expect.any(String) });
  });

  it("takes the in-flight lock only after reading the envelope and verifying the signature", async () => {
    const { chain, relayer, sigFor, tx } = setup();
    // A slow envelope read for a bogus request must not block the real claim.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const origEnv = chain.envelopeOf.bind(chain);
    let n = 0;
    chain.envelopeOf = async (id) => {
      if (n++ === 0) await gate;
      return origEnv(id);
    };
    const bogus = relayer.claim({ id: 9, to: ADDR_BOB, sig: SIG }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 5));
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) })).resolves.toMatchObject({ txHash: expect.any(String) });
    release();
    expect(await bogus).toMatchObject({ status: 400, code: "bad_signature" });
    // Bad signatures never reach gnokey and never hold the lock.
    for (let i = 0; i < 3; i++) {
      await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig: SIG })).rejects.toMatchObject({ code: "bad_signature" });
    }
    expect(tx.calls.filter((c) => c.kind === "simulate")).toHaveLength(1);
  });

  it("maps an unreachable chain while reading the envelope to 503", async () => {
    const { chain, relayer, sigFor } = setup();
    chain.envelopeOf = async () => {
      throw new Error("fetch failed http://10.0.0.5:26657");
    };
    const err = await relayer.claim({ id: 9, to: ADDR_BOB, sig: sigFor(9, ADDR_BOB) }).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: "chain_unavailable" });
    expect(err.message).not.toContain("http");
  });
});
