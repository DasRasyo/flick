// Link-claim relayer: checks a claim locally, then submits ClaimLink with the
// relayer key (which earns the envelope's relay fee and pays the gas).
// The server never sees the link secret: only the signature made with it.

import type { ChainReader, TxSender } from "./chain/types.js";
import { realmAddress } from "./chain/address.js";
import { DeadlineError, FeeCapError, GasPriceTooHighError, isUnfunded, TxError } from "./chain/types.js";
import { silentLogger, type Logger } from "./log.js";
import { ApiError, badRequest, busyError, unfundedError } from "./errors.js";
import { claimMessage, verifyEd25519 } from "./util/claim.js";
import { BusyError } from "./util/queue.js";
import { isEnvelopeId, isG1Address, isLowerHex } from "./util/validate.js";

export interface ClaimRequest {
  id: number;
  to: string;
  sig: string;
}

/** Strictly validates the JSON body of POST /relay/claim. */
export function parseClaimBody(body: unknown): ClaimRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("bad_body", "Expected a JSON object.");
  const b = body as Record<string, unknown>;
  const extra = Object.keys(b).filter((k) => !["id", "to", "sig"].includes(k));
  if (extra.length) throw badRequest("bad_body", "Unexpected fields in request.");
  if (!isEnvelopeId(b.id)) throw badRequest("bad_id", "id must be a positive envelope number.");
  const id = Number(b.id);
  if (!Number.isSafeInteger(id)) throw badRequest("bad_id", "id is out of range.");
  if (!isG1Address(b.to)) throw badRequest("bad_address", "to must be a valid g1… address.");
  if (!isLowerHex(b.sig, 64)) throw badRequest("bad_signature", "sig must be 128 lowercase hex characters.");
  return { id, to: b.to, sig: b.sig };
}

/** A refusal by the realm itself (VM panic) is remembered this long. */
const REJECT_TTL_MS = 5 * 60_000;
/** fee_too_low depends on the gas price: remembered briefly only. */
const FEE_TTL_MS = 30_000;
const FAIL_CACHE_MAX = 5_000;

/** A claim answers within this long, queue wait included (the web gives up after 60 s). */
export const CLAIM_DEADLINE_MS = 45_000;

export interface RelayerOptions {
  now?: () => number; // ms
  /** Total time a claim may take before it answers (default CLAIM_DEADLINE_MS). */
  deadlineMs?: number;
  /** Operator log: claim transactions that failed for a reason other than a realm refusal. */
  log?: Logger;
}

/**
 * User-facing text for a realm panic during ClaimLink. Known panics get a
 * friendly sentence; anything else a generic one. Raw gnokey/chain text is
 * never shown (it can contain internal URLs).
 */
export function claimRejectionMessage(chainMessage: string): string {
  return CLAIM_REJECTIONS[claimRejectionReason(chainMessage)];
}

export type ClaimRejectionReason = "gone" | "bad_signature" | "bad_recipient" | "session_key" | "other";

const CLAIM_REJECTIONS: Record<ClaimRejectionReason, string> = {
  gone: "This link was already claimed, cancelled or refunded.",
  bad_signature: "The signature does not match this link.",
  bad_recipient: "That address can't receive this Flick. Enter your own wallet address.",
  session_key: "This claim can't be sent from a session key.",
  other: "The chain refused this claim. Your GNOT is safe in the Flick.",
};

/** Machine-readable cause of a realm panic during ClaimLink (`reason` in the 409 body). */
export function claimRejectionReason(chainMessage: string): ClaimRejectionReason {
  const m = chainMessage.toLowerCase();
  if (m.includes("no such link envelope") || m.includes("no such envelope")) return "gone";
  if (m.includes("invalid signature") || m.includes("bad signature")) return "bad_signature";
  if (m.includes("recipient cannot be this realm") || m.includes("invalid recipient address")) return "bad_recipient";
  if (m.includes("session key")) return "session_key";
  return "other";
}

export const gasPriceHighError = () =>
  new ApiError(
    503,
    "gas_price_high",
    "Network fees are unusually high right now. Your GNOT is safe in the Flick; try again later.",
  );

const feeTooLow = () =>
  new ApiError(409, "fee_too_low", "The network fee is higher than this link's relay fee right now. Try again later.");

/**
 * The broadcast got no clear answer (gnokey killed by its timeout, transport
 * timeout or reset), or the claim's deadline passed while it was being sent:
 * the transaction may still be committed. Not a relay-side code on the web, so
 * the page watches the Flick for a while instead of offering to submit it again.
 */
const claimPending = () =>
  new ApiError(
    503,
    "claim_pending",
    "The claim was sent but not confirmed yet. Check your wallet in a minute before trying again; your GNOT is safe.",
  );

const goneError = () => new ApiError(404, "not_found", "This link was already claimed, cancelled or refunded.");

const chainUnavailable = () =>
  new ApiError(503, "chain_unavailable", "The chain is not reachable right now. Please try again.");

/**
 * DoS hardening:
 * - `to` equal to the realm's own address is refused locally (the realm
 *   would refuse it too, but only after a gnokey simulation);
 * - a refusal by the realm itself (VM panic, deterministic) is remembered per
 *   (id, to) for 5 minutes; fee_too_low for 30 s; transient failures (exec,
 *   transport, timeout, keybase lock) are never remembered (503);
 * - at most one claim per envelope id is in flight (409), taken only after the
 *   envelope was read and the signature verified, so a bogus request can't
 *   block a real claim;
 * - relayer work is refused with 503 "busy" when the gnokey queue is full;
 * - the gas fee must be covered by the envelope's relay fee (409 fee_too_low).
 *   fee_too_low is remembered per envelope id (not per recipient), so the
 *   holder of one link can't force a new simulation with every new `to`;
 * - a broadcast without a clear answer (timeout, dropped connection) is 503
 *   claim_pending: it may still land, so the client must not resubmit. Any
 *   other broadcast failure (refused by the node, failed on chain) looks the
 *   envelope up once: still there → 503 chain_unavailable (the client may
 *   submit it itself), gone → 404 not_found;
 * - a claim answers within 45 s from its arrival, chain reads and queue wait
 *   included (the web gives up at 60 s): past that, claim_pending if the
 *   broadcast job had actually started (and no clear failure is known yet),
 *   else 503 busy; a job that has not started yet is dropped, never run late.
 */
export class Relayer {
  readonly realmAddr: string;
  private readonly failed = new Map<string, { until: number; err: ApiError }>();
  private readonly inFlight = new Set<number>();
  private readonly now: () => number;
  private readonly deadlineMs: number;
  private readonly log: Logger;

  constructor(
    private readonly chain: ChainReader,
    private readonly tx: TxSender,
    private readonly chainId: string,
    private readonly realmPath: string,
    opts: RelayerOptions = {},
  ) {
    this.realmAddr = realmAddress(realmPath);
    this.now = opts.now ?? Date.now;
    this.deadlineMs = opts.deadlineMs ?? CLAIM_DEADLINE_MS;
    this.log = opts.log ?? silentLogger;
  }

  private remember(key: string, err: ApiError, ttlMs: number): ApiError {
    const t = this.now();
    if (this.failed.size >= FAIL_CACHE_MAX) {
      for (const [k, v] of this.failed) if (t >= v.until) this.failed.delete(k);
      if (this.failed.size >= FAIL_CACHE_MAX) this.failed.delete(this.failed.keys().next().value!);
    }
    this.failed.set(key, { until: t + ttlMs, err });
    return err;
  }

  async claim(req: ClaimRequest): Promise<{ txHash: string; height: number }> {
    // The deadline counts from the request's arrival, chain reads included.
    const ctl = new AbortController();
    // True only while the broadcast job runs and no clear failure is known: then the outcome is unknown.
    const progress = { sending: false };
    const work = this.claimWork(req, ctl.signal, progress);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort(); // a job still waiting in the queue is dropped
        reject(progress.sending ? claimPending() : busyError());
      }, this.deadlineMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
      work.catch(() => undefined); // after the deadline its outcome no longer has a listener
    }
  }

  private async claimWork(
    req: ClaimRequest,
    signal: AbortSignal,
    progress: { sending: boolean },
  ): Promise<{ txHash: string; height: number }> {
    if (req.to === this.realmAddr) {
      throw badRequest("bad_address", "That is the address of the Flick contract itself. Enter your own wallet address.");
    }
    const key = `${req.id}:${req.to}`;
    const cached = this.failed.get(key);
    if (cached) {
      if (this.now() < cached.until) throw cached.err;
      this.failed.delete(key);
    }
    let env;
    try {
      env = await this.chain.envelopeOf(req.id);
    } catch {
      throw chainUnavailable();
    }
    if (!env || env.kind !== "link") throw goneError();
    const msg = claimMessage(this.chainId, this.realmPath, env.id, env.key, req.to);
    if (!verifyEd25519(env.key, msg, req.sig)) {
      throw new ApiError(400, "bad_signature", "The signature does not match this link.");
    }
    // Above the gas price cap nothing is broadcast: say so (503 gas_price_high)
    // instead of a fee_too_low that only follows from the spike.
    if (await this.gasPriceTooHigh()) throw gasPriceHighError();
    const feeKey = `fee:${req.id}`;
    const feeCached = this.failed.get(feeKey);
    if (feeCached) {
      if (this.now() < feeCached.until) throw feeCached.err;
      this.failed.delete(feeKey);
    }
    // The deadline already answered (busy): don't take the lock or queue anything.
    if (signal.aborted) throw busyError();
    // Only a request that proves knowledge of the link secret may hold the lock.
    if (this.inFlight.has(req.id)) {
      throw new ApiError(409, "claim_in_progress", "This Flick is already being claimed. Wait a few seconds and check your wallet.");
    }
    this.inFlight.add(req.id);
    // The lock is held until the work itself is over, even when the deadline answered first.
    try {
      return await this.submit(env.id, env.fee, req, key, signal, progress);
    } finally {
      this.inFlight.delete(req.id);
    }
  }

  private async gasPriceTooHigh(): Promise<boolean> {
    try {
      return (await this.tx.gasPriceTooHigh?.()) ?? false;
    } catch {
      return false;
    }
  }

  private async submit(
    id: number,
    relayFee: number,
    req: ClaimRequest,
    key: string,
    signal: AbortSignal,
    progress: { sending: boolean },
  ): Promise<{ txHash: string; height: number }> {
    const args = [String(id), req.to, req.sig];
    try {
      const sim = await this.tx.simulate("relayer", "ClaimLink", args, { signal });
      // Profitable when the relay fee covers simulated gas × 1.05; the broadcast
      // never attaches more than the relay fee (maxFee, see chain/gnokey.ts planGas).
      const cost = await this.tx.minFeeForSimulated(sim.gasUsed);
      if (cost > BigInt(relayFee)) throw this.remember(`fee:${id}`, feeTooLow(), FEE_TTL_MS);
      if (signal.aborted) throw new DeadlineError();
      const r = await this.tx.send("relayer", "ClaimLink", args, {
        simulated: sim,
        maxFee: BigInt(relayFee),
        signal,
        // Only from here may it land: a send still queued at the deadline is dropped (busy).
        onStart: () => (progress.sending = true),
      });
      return { txHash: r.txHash, height: r.height };
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (e instanceof DeadlineError) throw busyError(); // the deadline already answered
      if (e instanceof FeeCapError) throw this.remember(`fee:${id}`, feeTooLow(), FEE_TTL_MS);
      if (e instanceof BusyError) throw busyError();
      if (e instanceof GasPriceTooHighError) throw gasPriceHighError();
      if (e instanceof TxError) {
        // Not a realm refusal: wrong GNOKEY_PASSWORD, node down, timeout... the operator must see it.
        // The reason is gnokey's error line (no secrets: the password only goes to stdin).
        if (!e.vmPanic) this.log.warn("claim tx failed", { stage: e.stage, reason: e.chainMessage.slice(0, 300) });
        if (isUnfunded(e.chainMessage)) throw unfundedError();
        if (e.vmPanic) {
          // The realm refused (in our simulation or gnokey's re-simulation): deterministic.
          const reason = claimRejectionReason(e.chainMessage);
          throw this.remember(key, new ApiError(409, "claim_rejected", CLAIM_REJECTIONS[reason], reason), REJECT_TTL_MS);
        }
        if (e.stage === "broadcast") {
          if (e.outcomeUnknown) throw claimPending();
          // A clear failure: the outcome is known, so a deadline during the lookup below answers busy.
          progress.sending = false;
          // A clear failure (the node refused it, or it failed on chain): it did
          // not land. Unless someone else claimed meanwhile, the client may retry
          // or submit it itself.
          let still;
          try {
            still = await this.chain.envelopeOf(id);
          } catch {
            throw chainUnavailable();
          }
          throw still ? chainUnavailable() : goneError();
        }
      }
      // gnokey exec/transport/timeout/keybase-lock failures: transient, not remembered.
      throw chainUnavailable();
    }
  }
}
