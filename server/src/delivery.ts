// ClaimPending with batch backoff and a fee-vs-gas check, shared by the bot
// (Claim button, /claim, after Bind) and the keeper.
//
// - Batches start at 5 envelopes; when the simulation runs out of gas the
//   batch is halved (5 → 2 → 1).
// - The relay fees of the envelopes the call would deliver must cover the
//   simulated gas × 1.05 (storage refunds are ignored); otherwise nothing is
//   broadcast. The broadcast never attaches more gas fee than those fees.
// - Every simulation failure is logged (never a silent "nothing waiting").

import type { ChainEvents } from "./chain/events.js";
import type { Logger } from "./log.js";
import { errMsg, silentLogger } from "./log.js";
import type { ChainReader, Envelope, SimResult, TxSender } from "./chain/types.js";
import { FeeCapError, GasPriceTooHighError, isDailyCap, isOutOfGas, isUnfunded, returnedInt, TxError } from "./chain/types.js";
import { BusyError } from "./util/queue.js";

export const CLAIM_BATCHES = [5, 2, 1] as const;
/** Waiting envelopes the realm looks at per payout call (realm maxPayoutScan). */
export const MAX_PAYOUT_SCAN = 20;

export type PrepareResult =
  | { kind: "ready"; handle: string; batch: number; count: number; amount: number | null; fees: number; totalBefore: number; scanned: Envelope[]; sim: SimResult }
  | { kind: "nothing" } // nothing waits (or someone else delivered first)
  | { kind: "capped" } // daily cap for new receiving addresses: retry later
  | { kind: "fee_too_low"; fees: number; cost: bigint }
  | { kind: "gas_price_high" }
  | { kind: "unfunded" } // relayer key can't pay gas
  | { kind: "busy" } // transaction queue full
  | { kind: "failed"; reason: string };

export type StepResult =
  | { kind: "sent"; count: number; amount: number; txHash: string }
  | Exclude<PrepareResult, { kind: "ready" }>;

export interface DeliveryDeps {
  chain: ChainReader;
  events?: ChainEvents | null;
  tx: TxSender;
  log?: Logger;
  background?: boolean;
  /** Known envelopes (the keeper already has them): avoids EnvelopeOf queries. */
  envelopes?: Map<number, Envelope>;
}

/** Simulates ClaimPending for `handle` (with backoff) and checks the fee. Never broadcasts. */
export async function prepareClaimPending(d: DeliveryDeps, handle: string): Promise<PrepareResult> {
  const log = d.log ?? silentLogger;
  let pending;
  try {
    if (await d.tx.gasPriceTooHigh?.()) return { kind: "gas_price_high" };
    pending = await d.chain.pendingOf(handle);
  } catch (e) {
    return { kind: "failed", reason: `pending lookup failed: ${errMsg(e)}` };
  }
  if (pending.count === 0) return { kind: "nothing" };
  for (const batch of CLAIM_BATCHES) {
    let sim: SimResult;
    try {
      sim = await d.tx.simulate("relayer", "ClaimPending", [handle, String(batch)], { background: d.background });
    } catch (e) {
      if (e instanceof BusyError) return { kind: "busy" };
      if (!(e instanceof TxError)) return { kind: "failed", reason: errMsg(e) };
      const msg = e.chainMessage;
      if (isOutOfGas(msg) && batch > 1) {
        log.info("ClaimPending simulation out of gas, smaller batch", { batch });
        continue;
      }
      if (isDailyCap(msg)) {
        log.info("ClaimPending waits for the daily cap of new receiving addresses");
        return { kind: "capped" };
      }
      if (/nothing waiting/i.test(msg)) {
        log.info("ClaimPending simulation: nothing waiting");
        return { kind: "nothing" };
      }
      if (isUnfunded(msg)) {
        log.warn("ClaimPending simulation: relayer cannot pay gas", { err: msg });
        return { kind: "unfunded" };
      }
      log.warn("ClaimPending simulation failed", { batch, err: msg });
      return { kind: "failed", reason: msg };
    }
    // Without a parseable result only one payout is guaranteed by a successful simulation.
    const count = returnedInt(sim.returned) ?? 1;
    if (count < 1 || count > batch || count > pending.count || pending.count !== pending.ids.length) {
      return { kind: "failed", reason: "inconsistent ClaimPending simulation" };
    }
    // The realm may skip waiting envelopes that don't fit today's caps and
    // pay ones further back (it looks at up to 20), so which ones get paid
    // isn't known here: use the smallest relay fee among those it may pay as
    // a lower bound. Keep the amounts to match against the committed ids.
    const scanned: Envelope[] = [];
    let minFee = Number.MAX_SAFE_INTEGER;
    let amount = 0;
    for (const [i, id] of pending.ids.slice(0, MAX_PAYOUT_SCAN).entries()) {
      const env = d.envelopes?.get(id) ?? (await d.chain.envelopeOf(id).catch(() => null));
      if (!env || env.id !== id || env.kind !== "handle" || env.key !== handle) {
        return { kind: "failed", reason: "waiting envelope unavailable" };
      }
      scanned.push(env);
      minFee = Math.min(minFee, env.fee);
      if (i < count) amount += env.amount;
    }
    // A simulation reports how many fit, not which IDs. If skipping
    // different-sized transfers could change the sum, wait for a receipt.
    const exact = count === scanned.length || scanned.every(e => e.amount === scanned[0]?.amount);
    const fees = minFee * count;
    const cost = await d.tx.minFeeForSimulated(sim.gasUsed);
    if (BigInt(fees) < cost) {
      log.info("ClaimPending skipped: relay fees do not cover gas", { fees, cost: cost.toString() });
      return { kind: "fee_too_low", fees, cost };
    }
    return { kind: "ready", handle, batch, count, amount: exact ? amount : null, fees, totalBefore: pending.total, scanned, sim };
  }
  return { kind: "failed", reason: "out of gas" }; // unreachable: batch 1 returns above
}

type Prepared = Extract<PrepareResult, { kind: "ready" }>;

function paidAmount(p: Prepared, ids: number[], count: number): number | null {
  if (!count || ids.length !== count || new Set(ids).size !== count) return null;
  const paid = p.scanned.filter(e => ids.includes(e.id));
  return paid.length === count ? paid.reduce((sum, e) => sum + e.amount, 0) : null;
}

// A lost response may hide a successful transaction. A drop in PendingOf
// alone is ambiguous (cancel/refund). Require this relay's Claimed events.
async function recoverDelivery(d: DeliveryDeps, p: Prepared): Promise<StepResult | null> {
  if (!d.events) return null;
  const relayer = await d.tx.address("relayer");
  if (!relayer) return null;
  const tip = await d.events.latestHeight();
  const heights = await d.events.heightsWithTxs(Math.max(1, tip - 19), tip);
  for (const height of heights.slice(-5).reverse()) {
    const ids = (await d.events.realmEvents(height))
      .filter(e => e.type === "Claimed" && e.attrs.handle === p.handle && e.attrs.relayer === relayer)
      .map(e => Number(e.attrs.id)).filter(id => p.scanned.some(e => e.id === id));
    const amount = paidAmount(p, ids, ids.length);
    if (amount !== null && ids.length <= p.batch) return { kind: "sent", count: ids.length, amount, txHash: "" };
  }
  return null;
}

/** Broadcasts a prepared ClaimPending. */
export async function sendPrepared(
  d: DeliveryDeps,
  p: Prepared,
): Promise<StepResult> {
  const log = d.log ?? silentLogger;
  try {
    const r = await d.tx.send("relayer", "ClaimPending", [p.handle, String(p.batch)], {
      beforeBroadcast: async () => {
        const current = await d.chain.pendingOf(p.handle);
        // Discard a stale simulation. Another call may have claimed the front
        // of the queue, changing both the payouts and their fee bound.
        const ids = current.ids.slice(0, MAX_PAYOUT_SCAN);
        if (ids.length !== p.scanned.length || ids.some((id, i) => id !== p.scanned[i]!.id)) {
          throw new Error("waiting envelopes changed while queued");
        }
      },
      simulated: p.sim,
      background: d.background,
      maxFee: BigInt(p.fees),
    });
    // The queue can change between simulation and commit. Only the receipt
    // can say how many were paid. Zero here means no confirmed count.
    const reported = returnedInt(r.returned) ?? r.claimedIds?.length ?? 0;
    const count = reported > 0 && reported <= p.batch ? reported : 0;
    let amount = paidAmount(p, r.claimedIds ?? [], count);
    if (r.claimedIds === undefined && count > 0) {
      // Older CLI with a committed count but no events. Never replace
      // conflicting receipt IDs with cancellations observed in the queue.
      const after = await d.chain.pendingOf(p.handle).catch(() => null);
      if (after) amount = paidAmount(p, p.scanned.filter(e => !after.ids.includes(e.id)).map(e => e.id), count);
    }
    if (amount === null) log.warn("ClaimPending committed but amount unconfirmed", { txHash: r.txHash });
    return { kind: "sent", count, amount: amount ?? 0, txHash: r.txHash };
  } catch (e) {
    if (e instanceof TxError && e.outcomeUnknown) {
      const confirmed = await recoverDelivery(d, p).catch(() => null);
      if (confirmed) return confirmed;
    }
    if (e instanceof GasPriceTooHighError) return { kind: "gas_price_high" };
    if (e instanceof BusyError) return { kind: "busy" };
    if (e instanceof FeeCapError) {
      log.info("ClaimPending skipped: gas price rose above the relay fees", { fees: p.fees, cost: e.minFee.toString() });
      return { kind: "fee_too_low", fees: p.fees, cost: e.minFee };
    }
    if (e instanceof TxError && isUnfunded(e.chainMessage)) return { kind: "unfunded" };
    const reason = e instanceof TxError ? e.chainMessage : errMsg(e);
    log.warn("ClaimPending broadcast failed", { err: reason });
    return { kind: "failed", reason };
  }
}

/** prepare + send. */
export async function claimPendingStep(d: DeliveryDeps, handle: string): Promise<StepResult> {
  const p = await prepareClaimPending(d, handle);
  if (p.kind !== "ready") return p;
  return sendPrepared(d, p);
}
