import { describe, expect, it } from "vitest";
import { claimPendingStep } from "../src/delivery.js";
import { ADDR_RELAYER, envelope, FakeChain, FakeEvents, FakeTx } from "./fakes.js";

// The realm skips waiting envelopes that don't fit today's caps and pays
// later ones, so the server must not assume it pays from the front.
describe("ClaimPending when the realm skips envelopes", () => {
  it("reports the amount actually delivered and uses the smallest fee as the fee bound", async () => {
    const chain = new FakeChain();
    const tx = new FakeTx();
    const h = "discord:777";
    // Front: two big envelopes (won't fit), behind: three small ones (paid).
    chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: h, amount: 2_000_000, fee: 90_000 }));
    chain.envelopes.set(2, envelope({ id: 2, kind: "handle", key: h, amount: 2_000_000, fee: 90_000 }));
    for (const id of [3, 4, 5]) chain.envelopes.set(id, envelope({ id, kind: "handle", key: h, amount: 100_000, fee: 30_000 }));
    tx.returned = (func) => (func === "ClaimPending" ? "(3 int)" : null);
    tx.onSend = (func) => {
      if (func === "ClaimPending") for (const id of [3, 4, 5]) chain.envelopes.delete(id);
    };
    const r = await claimPendingStep({ chain, tx }, h);
    expect(r.kind).toBe("sent");
    if (r.kind !== "sent") return;
    expect(r.count).toBe(3);
    expect(r.amount).toBe(300_000); // not 2 + 2 + 0.1 GNOT
    // The fee cap used for the broadcast is a lower bound: 3 × the smallest fee.
    expect(tx.sends("ClaimPending")[0]!.opts?.maxFee).toBe(90_000n);
  });
});

describe("ClaimPending delivery receipts", () => {
  function setup() {
    const chain = new FakeChain();
    const tx = new FakeTx();
    const events = new FakeEvents();
    const handle = "telegram:22";
    for (const id of [1, 2]) {
      chain.envelopes.set(id, envelope({ id, kind: "handle", key: handle, amount: id * 150_000 }));
    }
    tx.returned = () => "(1 int)";
    return { chain, tx, events, handle };
  }

  it("stops on a missing envelope even if an earlier one covers the fees", async () => {
    const d = setup();
    d.chain.envelopeOf = async id => id === 2 ? null : d.chain.envelopes.get(id)!;
    expect((await claimPendingStep(d, d.handle)).kind).toBe("failed");
    expect(d.tx.sends()).toHaveLength(0);
  });

  it("skips the simulation above the gas price cap", async () => {
    const d = setup();
    d.tx.priceTooHigh = true;
    expect((await claimPendingStep(d, d.handle)).kind).toBe("gas_price_high");
    expect(d.tx.calls).toHaveLength(0);
  });

  it("drops stale work when another delivery finishes during the queue wait", async () => {
    const d = setup();
    d.tx.wait = async kind => { if (kind === "send") d.chain.envelopes.delete(1); };
    expect((await claimPendingStep(d, d.handle)).kind).toBe("failed");
    expect(d.tx.sends()).toHaveLength(0);
  });

  it("counts only confirmed ids even when someone cancels another Flick", async () => {
    const d = setup();
    const send = d.tx.send.bind(d.tx);
    d.tx.send = async (...args) => ({ ...await send(...args), claimedIds: [2] });
    d.tx.onSend = () => d.chain.envelopes.clear();
    expect(await claimPendingStep(d, d.handle)).toMatchObject({ kind: "sent", count: 1, amount: 300_000 });
  });

  it("uses receipt ids when the payout count changed since simulation and the CLI lost the return value", async () => {
    const d = setup();
    d.tx.returned = () => "(2 int)";
    const send = d.tx.send.bind(d.tx);
    d.tx.send = async (...args) => ({ ...await send(...args), returned: null, claimedIds: [2] });
    d.tx.onSend = () => d.chain.envelopes.clear(); // #1 cancelled, #2 delivered
    expect(await claimPendingStep(d, d.handle)).toMatchObject({ kind: "sent", count: 1, amount: 300_000 });
  });

  it("does not guess the amount from the queue when the receipt contradicts it", async () => {
    const d = setup();
    const send = d.tx.send.bind(d.tx);
    d.tx.send = async (...args) => ({ ...await send(...args), claimedIds: [3] });
    d.tx.onSend = () => d.chain.envelopes.delete(1); // #1 cancelled, #3 arrived after simulation
    expect(await claimPendingStep(d, d.handle)).toMatchObject({ kind: "sent", amount: 0 });
  });

  it("does not treat a simulation as the payout count when the receipt lacks both count and ids", async () => {
    const d = setup();
    const send = d.tx.send.bind(d.tx);
    d.tx.send = async (...args) => ({ ...await send(...args), returned: null });
    d.tx.onSend = () => d.chain.envelopes.delete(1);
    expect(await claimPendingStep(d, d.handle)).toMatchObject({ kind: "sent", count: 0, amount: 0 });
  });

  it.each(["Claimed", "Cancelled", "Refunded"])("checks %s after a lost broadcast response", async type => {
    const d = setup();
    d.tx.broadcastError = () => {
      d.chain.envelopes.delete(1);
      d.events.blocks.set(100, [{ type, attrs: { id: "1", handle: d.handle, relayer: ADDR_RELAYER } }]);
      return "connection reset";
    };
    const result = await claimPendingStep(d, d.handle);
    if (type === "Claimed") expect(result).toMatchObject({ kind: "sent", count: 1, amount: 150_000 });
    else expect(result.kind).toBe("failed");
  });
});
