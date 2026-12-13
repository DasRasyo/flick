// Shapes of the realm's JSON views (docs/api.md) and the chain interfaces
// the rest of the server depends on (so tests can use fakes).

export interface Envelope {
  id: number;
  kind: "link" | "handle";
  sender: string;
  amount: number;
  fee: number;
  created: number;
  expires: number;
  expired: boolean;
  key: string; // pubKeyHex for links, handle for handle envelopes
  memo: string;
}

export interface ChainIntent {
  sender: string;
  handle: string;
  amount: number;
  envelope: number; // 0 when delivered directly
  direct: boolean;
  at: number;
}

export interface Pending {
  count: number;
  total: number;
  ids: number[];
}

export interface Binding {
  address: string;
  boundAt: number;
  attester: string;
  /** True while payouts to this binding count toward the daily bind cap. */
  probation: boolean;
}

export interface RealmConfig {
  admin: string;
  pendingAdmin?: string;
  deployedAt?: number;
  paused: boolean;
  pkgPath: string;
  appURL: string;
  maxAmount: number;
  minAmount: number;
  minFee: number;
  defaultExpiryHours: number;
  maxExpiryHours: number;
  maxPendingPerHandle: number;
  maxPendingCount: number;
  bindDailyCap: number;
  bindWindowUsed: number;
}

export interface RealmStats {
  envelopes: number;
  open: number;
  delivered: number; // ugnot
  deliveries: number;
  senders: number;
  handles: number;
}

export interface ChainReader {
  envelopeOf(id: number): Promise<Envelope | null>;
  addressOf(handle: string): Promise<string | null>;
  pendingOf(handle: string): Promise<Pending>;
  /** Intents are stored per sender (sender address + intent id). */
  intentStatus(sender: string, intentId: string): Promise<ChainIntent | null>;
  bindingOf(handle: string): Promise<Binding | null>;
  config(opts?: { fresh?: boolean }): Promise<RealmConfig>;
  openEnvelopes(afterId: number, max: number): Promise<Envelope[]>;
  isAttester(addr: string): Promise<boolean>;
  stats(): Promise<RealmStats>;
}

export type Role = "relayer" | "attester";

export interface SimResult {
  gasUsed: number;
  returned: string | null; // e.g. "(3 int)"
}

export interface TxResult {
  /** Confirmed by this transaction's Bound event, never by a queue size change. */
  bindPayout?: { count: number; amount: number };
  /** Envelope ids in this transaction's Claimed events, when the CLI exposes them. */
  claimedIds?: number[];
  txHash: string;
  height: number;
  gasUsed: number;
  gasWanted: number;
  fee: bigint; // ugnot paid for gas
  returned: string | null;
}

export interface TxOptions {
  /**
   * Keeper / background work: runs after user-facing work and may be refused
   * with BusyError when the queue is full (like all relayer work).
   * Attester work (Bind) always goes first; it is refused only when 40 Binds already wait.
   */
  background?: boolean;
  /**
   * Once aborted, a job that has not started yet is dropped (DeadlineError)
   * instead of running late: e.g. a relayed claim whose HTTP request already
   * answered claim_pending must not broadcast minutes later. A queued job is
   * taken out of the queue at once, so it no longer counts against its cap.
   */
  signal?: AbortSignal;
  /** Called when the job actually starts (its turn in the queue came and it was not dropped). */
  onStart?: () => void;
}

export interface SendOptions extends TxOptions {
  /** Revalidate a prepared call after queueing. Only read chain state here, never re-enter the queue. */
  beforeBroadcast?: () => Promise<void>;
  simulated?: SimResult;
  /** Highest gas fee (ugnot) to attach: the relay fee(s) this call earns. */
  maxFee?: bigint;
}

export interface TxSender {
  /**
   * Dry-runs a realm call. Throws TxError(stage "simulate") if it would fail,
   * BusyError (util/queue) if the transaction queue is full.
   */
  simulate(role: Role, func: string, args: string[], opts?: TxOptions): Promise<SimResult>;
  /**
   * Simulates (unless a fresh simulation is passed), then broadcasts with
   * gas-wanted = simulated × multiplier. Never broadcasts when simulation fails.
   * With `maxFee` (the relay fee(s) the call earns) the gas fee never exceeds
   * it: gas-wanted is lowered to what `maxFee` pays for, but not below
   * simulated × 1.05; otherwise FeeCapError and nothing is broadcast.
   */
  send(role: Role, func: string, args: string[], opts?: SendOptions): Promise<TxResult>;
  /**
   * Profitability threshold in ugnot: the fee for simulated gas × 1.05 at the
   * current gas price. A call is worth relaying when its reward ≥ this.
   */
  minFeeForSimulated(gasUsed: number): Promise<bigint>;
  /** Address of the key used for a role, if known. */
  address(role: Role): Promise<string | null>;
  /** True while the chain's gas price is above the configured maximum (broadcasts are refused). */
  gasPriceTooHigh?(): Promise<boolean>;
}

export class TxError extends Error {
  constructor(
    message: string,
    readonly stage: "simulate" | "broadcast" | "exec",
    /**
     * The realm's panic message or the chain/gnokey error line. For logs and
     * matching only: it can contain node URLs, so never show it to users.
     */
    readonly chainMessage: string,
    /**
     * The realm itself refused the call (gnokey output contains "VM panic"):
     * deterministic for the same state and arguments. False for exec,
     * transport, timeout, keybase-lock and similar failures.
     */
    readonly vmPanic = false,
    /**
     * Broadcast only: gnokey got no clear answer (killed by the timeout, or a
     * transport timeout/reset after sending), so the transaction may still be
     * committed. False when the node clearly refused it or it failed on chain.
     */
    readonly outcomeUnknown = false,
  ) {
    super(message);
  }
}

/** gnokey/tm2 output that means "sent, but no answer" (timeouts, a dropped connection). */
export function isUnknownOutcome(msg: string): boolean {
  return /deadline exceeded|timed? ?out|timeout|connection reset|broken pipe|\bEOF\b/i.test(msg);
}

/** A queued job was dropped because its caller's signal was aborted before it started. */
export class DeadlineError extends Error {
  constructor() {
    super("dropped: the request's deadline passed before the job started");
  }
}

/** The effective gas price is above MAX_GAS_PRICE_UGNOT_PER_1000: nothing is broadcast. */
export class GasPriceTooHighError extends Error {
  constructor(readonly price: { amount: bigint; gas: bigint }) {
    super(`gas price ${price.amount}ugnot/${price.gas}gas is above the configured maximum`);
  }
}

/**
 * The relay fee(s) `maxFee` can't pay for even simulated gas × 1.05 at the
 * current gas price: nothing was broadcast.
 */
export class FeeCapError extends Error {
  constructor(
    readonly maxFee: bigint,
    readonly minFee: bigint,
  ) {
    super(`gas fee ${minFee}ugnot is above the relay fee ${maxFee}ugnot`);
  }
}

/** The chain ran the call out of gas (raise gas or do less per call). */
export function isOutOfGas(msg: string): boolean {
  return /out of gas/i.test(msg);
}

/** The signing key cannot pay the gas fee. */
export function isUnfunded(msg: string): boolean {
  return /insufficient (funds|coins|fee)|insufficient balance|unknown address|account .*(does not exist|not found)/i.test(msg);
}

/** ClaimPending refused by the realm's daily cap for new receiving addresses. */
export function isDailyCap(msg: string): boolean {
  return /daily bind cap/i.test(msg);
}

/** Parses an int return value such as "(3 int)". */
export function returnedInt(returned: string | null): number | null {
  const m = /^\((\d+) u?int(?:8|16|32|64)?\)$/m.exec(returned ?? "");
  return m ? Number(m[1]) : null;
}
