// Keeper: periodically pages through open envelopes and
//   - refunds expired envelopes when the relay fee covers the gas, and
//   - delivers envelopes waiting on handles that are already bound
//     (ClaimPending in batches of 5, halved on out-of-gas; see delivery.ts).
//     Handles capped by the daily limit for new receiving addresses are
//     retried on every pass until everything is delivered — except EXPIRED
//     envelopes of a bound handle whose delivery is capped or unprofitable:
//     those are refunded to the sender (else they could wait forever).
// Safe to run next to other keepers: every call is simulated first and a
// failing simulation (someone else got there first) is skipped and logged.
// Each pass also warns when the relayer/attester gas balance is low.

import type { ChainEvents } from "./chain/events.js";
import type { Logger } from "./log.js";
import { errMsg, silentLogger } from "./log.js";
import type { ChainReader, Envelope, TxSender } from "./chain/types.js";
import { FeeCapError, GasPriceTooHighError, isUnfunded, TxError } from "./chain/types.js";
import { claimPendingStep, type StepResult } from "./delivery.js";
import type { FundsMonitor } from "./health.js";
import { BusyError } from "./util/queue.js";

export interface KeeperStats {
  scanned: number;
  refunded: number;
  claimedHandles: number; // successful ClaimPending calls
  skipped: number;
  capped: number; // ClaimPending refused by the daily bind cap (retry later)
  errors: number;
}

const PAGE = 50;
const MAX_PAGES = 200; // 10,000 envelopes per run at most
const MAX_CALLS_PER_HANDLE = 40;

export interface KeeperOptions {
  events?: ChainEvents;
  /** Called after ClaimPending delivered GNOT to a handle (bot DMs). */
  onDelivered?: (handle: string, ugnot: number) => void;
  /** Gas balances; a warning is logged on every pass while low. */
  funds?: FundsMonitor;
}

export class Keeper {
  private running = false;
  /**
   * Where the next pass starts: a pass that stops at MAX_PAGES continues from
   * its last envelope next time, so with more than 10,000 open envelopes the
   * later ones are still reached (then it starts again from 0).
   */
  private cursor = 0;
  private timer: NodeJS.Timeout | null = null;
  private initial: NodeJS.Timeout | null = null;

  constructor(
    private readonly chain: ChainReader,
    private readonly tx: TxSender,
    private readonly log: Logger = silentLogger,
    private readonly opts: KeeperOptions = {},
  ) {}

  start(intervalMs: number): void {
    if (intervalMs <= 0 || this.timer) return;
    const tick = () => {
      void this.runOnce().catch((e) => this.log.warn("keeper run failed", { err: errMsg(e) }));
    };
    this.initial = setTimeout(tick, 5_000).unref();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.initial) clearTimeout(this.initial);
    this.initial = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One full pass. Returns counters; never throws for per-envelope failures. */
  /** Set when a refund failed because the relayer account has no funds (stops the pass). */
  private unfunded = false;

  async runOnce(): Promise<KeeperStats> {
    const stats: KeeperStats = { scanned: 0, refunded: 0, claimedHandles: 0, skipped: 0, capped: 0, errors: 0 };
    if (this.running) return stats;
    this.running = true;
    try {
      await this.checkFunds();
      // Nothing can be broadcast above the gas price cap: one warning per pass
      // instead of a simulation and two warnings per envelope.
      if (await this.tx.gasPriceTooHigh?.()) {
        this.log.warn("keeper pass skipped: chain gas price above MAX_GAS_PRICE_UGNOT_PER_1000");
        return stats;
      }
      this.unfunded = false;
      const boundCache = new Map<string, boolean | null>();
      const handlesToClaim = new Map<string, number>();
      const expiredBound = new Map<string, Envelope[]>(); // bound handle → its expired envelopes
      const known = new Map<number, Envelope>();
      const expired: Envelope[] = [];
      let after = this.cursor;
      let complete = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const list = await this.chain.openEnvelopes(after, PAGE);
        for (const env of list) {
          stats.scanned++;
          known.set(env.id, env);
          after = Math.max(after, env.id);
          if (env.kind === "handle") {
            let bound = boundCache.get(env.key);
            if (bound === undefined) {
              try {
                bound = (await this.chain.addressOf(env.key)) !== null;
              } catch (e) {
                // Unknown binding: defer this handle, including expired Flicks.
                // Other handles and unrelated refunds can still proceed.
                bound = null;
                stats.errors++;
                this.log.warn("binding lookup unavailable", { err: errMsg(e) });
              }
              boundCache.set(env.key, bound);
            }
            if (bound === null) {
              stats.skipped++;
              continue;
            }
            if (bound) {
              // Delivering beats refunding: the recipient already linked.
              handlesToClaim.set(env.key, (handlesToClaim.get(env.key) ?? 0) + 1);
              if (env.expired) expiredBound.set(env.key, [...(expiredBound.get(env.key) ?? []), env]);
              continue;
            }
          }
          if (env.expired) expired.push(env);
        }
        if (list.length < PAGE) {
          complete = true;
          break;
        }
      }
      this.cursor = complete ? 0 : after;

      for (const [handle, count] of handlesToClaim) {
        const stop = await this.deliver(stats, handle, count, known);
        const exp = expiredBound.get(handle);
        if (exp && (stop === "capped" || stop === "fee_too_low")) {
          // Delivery can't happen now (daily cap) or isn't worth the gas: give
          // expired envelopes that still wait back to their senders.
          let still: Set<number>;
          try {
            still = new Set((await this.chain.pendingOf(handle)).ids);
          } catch (e) {
            this.log.debug("pending lookup failed", { err: errMsg(e) });
            continue;
          }
          for (const env of exp) if (still.has(env.id)) expired.push(env);
        }
      }
      for (const env of expired) {
        if (await this.attempt(stats, "Refund", [String(env.id)], env.fee)) stats.refunded++;
        if (this.unfunded) break; // the relayer can't pay gas: the rest would fail the same way
      }
      if (stats.refunded || stats.claimedHandles || stats.errors) {
        this.log.info("keeper pass", { ...stats });
      } else if (stats.skipped) {
        this.log.debug("keeper pass", { ...stats });
      }
      return stats;
    } finally {
      this.running = false;
    }
  }

  private async checkFunds(): Promise<void> {
    if (!this.opts.funds) return;
    try {
      const f = await this.opts.funds.funds({ fresh: true });
      for (const role of f.low) {
        this.log.warn("gas balance low: fund this key", {
          role,
          address: role === "relayer" ? f.relayer : f.attester,
          balance: role === "relayer" ? f.relayerBalance : f.attesterBalance,
          min: f.minGasBalance,
        });
      }
      if (f.unknown.length) this.log.debug("gas balance unknown (chain unreachable?)", { roles: f.unknown });
    } catch (e) {
      this.log.debug("funds check failed", { err: errMsg(e) });
    }
  }

  /**
   * ClaimPending until nothing is left (or capped / unprofitable / failing).
   * Returns why it stopped ("sent" when it delivered everything counted).
   */
  private async deliver(stats: KeeperStats, handle: string, count: number, known: Map<number, Envelope>): Promise<StepResult["kind"]> {
    let last: StepResult["kind"] = "sent";
    let delivered = 0;
    let total = 0;
    for (let calls = 0; calls < MAX_CALLS_PER_HANDLE && delivered < count; calls++) {
      const r = await claimPendingStep({ chain: this.chain, tx: this.tx, log: this.log, background: true, envelopes: known, events: this.opts.events }, handle);
      if (r.kind === "sent") {
        stats.claimedHandles++;
        delivered += Math.max(1, r.count);
        total += r.amount;
        continue;
      }
      last = r.kind;
      if (r.kind === "capped") stats.capped++;
      if (r.kind === "failed" || r.kind === "unfunded") stats.errors++;
      else stats.skipped++;
      break;
    }
    if (total > 0) this.opts.onDelivered?.(handle, total);
    return last;
  }

  private async attempt(
    stats: KeeperStats,
    func: "Refund",
    args: string[],
    reward: number,
  ): Promise<boolean> {
    try {
      const sim = await this.tx.simulate("relayer", func, args, { background: true });
      const cost = await this.tx.minFeeForSimulated(sim.gasUsed);
      if (BigInt(reward) < cost) {
        stats.skipped++;
        return false;
      }
      await this.tx.send("relayer", func, args, { simulated: sim, background: true, maxFee: BigInt(reward) });
      return true;
    } catch (e) {
      if (e instanceof BusyError || e instanceof FeeCapError || e instanceof GasPriceTooHighError) {
        stats.skipped++;
        return false;
      }
      if (e instanceof TxError && isUnfunded(e.chainMessage ?? errMsg(e))) this.unfunded = true;
      if (e instanceof TxError && e.vmPanic && !isUnfunded(e.chainMessage)) {
        // Usually: already refunded/claimed by someone else.
        this.log.info("keeper simulation refused", { func, err: e.chainMessage });
        stats.skipped++;
        return false;
      }
      stats.errors++;
      this.log.warn("keeper tx failed", { func, err: errMsg(e) });
      return false;
    }
  }
}
