import type {
  Binding,
  ChainIntent,
  ChainReader,
  Envelope,
  Pending,
  RealmConfig,
  RealmStats,
  Role,
  SendOptions,
  SimResult,
  TxOptions,
  TxResult,
  TxSender,
} from "../src/chain/types.js";
import { DeadlineError, FeeCapError, isUnknownOutcome, TxError } from "../src/chain/types.js";
import { feeAt, minGasWanted, planGas, type GasPrice } from "../src/chain/gnokey.js";
import { RpcUnsupportedError, type ChainEvents, type RealmEvent } from "../src/chain/events.js";
import { RpcError } from "../src/chain/rpc.js";

export const ADDR_BOB = "g1z2plytve3346nrmxpp3sstwy3a64zqfgm3sjsg";
export const ADDR_ALICE = "g1q9t0mfd326xjwvwky6gu4u7vp23mswm6nnmjpd";
export const ADDR_RELAYER = "g1uw6xu4vscpt0pknsk9p0pyrkqdzlazk5szktug";
export const ADDR_ATTESTER = "g1vmum069cr4dpxaeec73e6v7qmgese2g45pxqye";

export const defaultRealmConfig = (): RealmConfig => ({
  admin: ADDR_ALICE,
  paused: false,
  pkgPath: "gno.land/r/test/flick",
  appURL: "",
  maxAmount: 500_000_000,
  minAmount: 100_000,
  minFee: 20_000,
  defaultExpiryHours: 168,
  maxExpiryHours: 720,
  maxPendingPerHandle: 500_000_000,
  maxPendingCount: 100,
  bindDailyCap: 1_000_000_000,
  bindWindowUsed: 0,
});

export class FakeChain implements ChainReader {
  envelopes = new Map<number, Envelope>();
  bindings = new Map<string, string>();
  pending = new Map<string, Pending>();
  intents = new Map<string, ChainIntent>();
  cfg: RealmConfig = defaultRealmConfig();
  attesters = new Set<string>([ADDR_ATTESTER]);
  /** Handles whose binding is on probation. */
  probation = new Set<string>();
  statsValue: RealmStats = { envelopes: 63, open: 1, delivered: 14_300_000, deliveries: 19, senders: 1, handles: 6 };
  failing = false;
  calls: string[] = [];

  private check(name: string) {
    this.calls.push(name);
    if (this.failing) throw new Error("chain down");
  }
  async envelopeOf(id: number) {
    this.check("envelopeOf");
    return this.envelopes.get(id) ?? null;
  }
  async addressOf(handle: string) {
    this.check("addressOf");
    return this.bindings.get(handle) ?? null;
  }
  async pendingOf(handle: string) {
    this.check("pendingOf");
    const set = this.pending.get(handle);
    if (set) return set;
    // Otherwise derived from the open handle envelopes (oldest first).
    const envs = [...this.envelopes.values()].filter((e) => e.kind === "handle" && e.key === handle).sort((a, b) => a.id - b.id);
    return { count: envs.length, total: envs.reduce((n, e) => n + e.amount, 0), ids: envs.map((e) => e.id) };
  }
  /** Keyed by `${sender}/${intentId}`. */
  async intentStatus(sender: string, id: string) {
    this.check("intentStatus");
    return this.intents.get(`${sender}/${id}`) ?? null;
  }
  async bindingOf(handle: string) {
    this.check("bindingOf");
    const a = this.bindings.get(handle);
    return a ? ({ address: a, boundAt: 1, attester: ADDR_ATTESTER, probation: this.probation.has(handle) } as Binding) : null;
  }
  async config() {
    this.check("config");
    return this.cfg;
  }
  async openEnvelopes(afterId: number, max: number) {
    this.check("openEnvelopes");
    return [...this.envelopes.values()].filter((e) => e.id > afterId).sort((a, b) => a.id - b.id).slice(0, max);
  }
  async isAttester(addr: string) {
    this.check("isAttester");
    return this.attesters.has(addr);
  }
  async stats() {
    this.check("stats");
    return this.statsValue;
  }
}

export interface TxCall {
  role: Role;
  func: string;
  args: string[];
  kind: "simulate" | "send";
  opts?: SendOptions;
  gasWanted?: number;
  fee?: bigint;
}

export class FakeTx implements TxSender {
  calls: TxCall[] = [];
  /** Return a realm panic message (a "VM panic") to make the simulation of this call fail. */
  simulateError: (func: string, args: string[]) => string | null = () => null;
  /** Return an exec/transport error (not a VM panic) to make the simulation fail. */
  simulateTransient: (func: string, args: string[]) => string | null = () => null;
  /** Return an error (not a VM panic) to make the broadcast fail. */
  broadcastError: (func: string, args: string[]) => string | null = () => null;
  /** For gasPriceTooHigh(). */
  priceTooHigh = false;
  gasUsed = 10_000_000;
  bindPayout?: TxResult["bindPayout"];
  onSend: (func: string, args: string[]) => void = () => {};
  height = 100;
  /** Return value of a simulation, e.g. "(3 int)". */
  returned: (func: string, args: string[]) => string | null = () => null;
  /** Throw this (e.g. BusyError) from simulate/send. */
  throwError: (func: string) => Error | null = () => null;
  /** Awaited before a job "starts" (like a wait in the gnokey queue); a job whose signal is aborted by then is dropped. */
  wait: (kind: "simulate" | "send", func: string) => Promise<void> = async () => {};

  /** Awaited once a job has started (onStart called), e.g. a slow broadcast already under way: never dropped. */
  running: (kind: "simulate" | "send", func: string) => Promise<void> = async () => {};

  private async start(kind: "simulate" | "send", func: string, opts?: TxOptions): Promise<void> {
    await this.wait(kind, func);
    if (opts?.signal?.aborted) throw new DeadlineError();
    opts?.onStart?.();
    await this.running(kind, func);
  }

  async simulate(role: Role, func: string, args: string[], opts?: TxOptions): Promise<SimResult> {
    await this.start("simulate", func, opts);
    this.calls.push({ role, func, args, kind: "simulate", opts });
    const thrown = this.throwError(func);
    if (thrown) throw thrown;
    const err = this.simulateError(func, args);
    if (err) throw new TxError(`${func} simulation failed: ${err}`, "simulate", err, true);
    const transient = this.simulateTransient(func, args);
    if (transient) throw new TxError(`${func} simulation failed: ${transient}`, "simulate", transient, false);
    return { gasUsed: this.gasUsed, returned: this.returned(func, args) };
  }
  /** Gas price used for fee planning (ugnot per `gas`). */
  price: GasPrice = { amount: 1n, gas: 1000n };
  /** Gas price at broadcast time (simulates a price rise between the check and the send). */
  sendPrice: GasPrice | null = null;
  async send(role: Role, func: string, args: string[], opts?: SendOptions): Promise<TxResult> {
    if (opts?.simulated) await this.start("send", func, opts);
    const sim = opts?.simulated ?? (await this.simulate(role, func, args, opts));
    const price = this.sendPrice ?? this.price;
    const plan = planGas(sim.gasUsed, price, 1.15, opts?.maxFee);
    if (!plan) throw new FeeCapError(opts?.maxFee ?? 0n, feeAt(minGasWanted(sim.gasUsed), price));
    await opts?.beforeBroadcast?.();
    this.calls.push({ role, func, args, kind: "send", opts, gasWanted: Number(plan.gasWanted), fee: plan.fee });
    const err = this.broadcastError(func, args);
    if (err) throw new TxError(`${func} broadcast failed: ${err}`, "broadcast", err, false, isUnknownOutcome(err));
    this.onSend(func, args);
    return { bindPayout: func === "Bind" ? this.bindPayout : undefined, txHash: "HASH" + this.calls.length, height: ++this.height, gasUsed: this.gasUsed, gasWanted: Number(plan.gasWanted), fee: plan.fee, returned: opts?.simulated?.returned ?? this.returned(func, args) };
  }
  async minFeeForSimulated(gasUsed: number): Promise<bigint> {
    return feeAt(minGasWanted(gasUsed), this.price);
  }
  async address(role: Role): Promise<string | null> {
    return role === "relayer" ? ADDR_RELAYER : ADDR_ATTESTER;
  }
  async gasPriceTooHigh(): Promise<boolean> {
    return this.priceTooHigh;
  }
  sends(func?: string): TxCall[] {
    return this.calls.filter((c) => c.kind === "send" && (!func || c.func === func));
  }
}

/** Makes FakeTx's ClaimPending remove the delivered handle envelopes from FakeChain. */
export function wireClaimPending(chain: FakeChain, tx: FakeTx): void {
  tx.returned = (func, args) => {
    if (func !== "ClaimPending") return null;
    const envs = [...chain.envelopes.values()].filter((e) => e.kind === "handle" && e.key === args[0]);
    return `(${Math.min(envs.length, Number(args[1]))} int)`;
  };
  const prev = tx.onSend;
  tx.onSend = (func, args) => {
    prev(func, args);
    if (func !== "ClaimPending") return;
    const envs = [...chain.envelopes.values()].filter((e) => e.kind === "handle" && e.key === args[0]).sort((a, b) => a.id - b.id);
    for (const e of envs.slice(0, Number(args[1]))) chain.envelopes.delete(e.id);
  };
}

export function envelope(p: Partial<Envelope> & { id: number }): Envelope {
  return {
    kind: "link",
    sender: ADDR_ALICE,
    amount: 1_000_000,
    fee: 20_000,
    created: 1_700_000_000,
    expires: 1_700_604_800,
    expired: false,
    key: "00".repeat(32),
    memo: "",
    ...p,
  };
}

/** Waits until queued microtasks/background work settle. */
export const flush = () => new Promise((r) => setTimeout(r, 10));

/** In-memory tm2 blocks for the fate scanner: height → realm events. */
export class FakeEvents implements ChainEvents {
  height = 100;
  blocks = new Map<number, RealmEvent[]>();
  unsupported = false;
  down = false;
  calls: string[] = [];
  /** Adds a realm event at a height (and moves the chain height up to it). */
  emit(height: number, type: string, id: number): void {
    const list = this.blocks.get(height) ?? [];
    list.push({ type, attrs: { id: String(id), sender: ADDR_ALICE } });
    this.blocks.set(height, list);
    if (height > this.height) this.height = height;
  }
  private check(): void {
    if (this.down) throw new RpcError("rpc unreachable", "network");
    if (this.unsupported) throw new RpcUnsupportedError("Method not found");
  }
  async latestHeight(): Promise<number> {
    if (this.down) throw new RpcError("rpc unreachable", "network");
    return this.height;
  }
  async heightsWithTxs(from: number, to: number): Promise<number[]> {
    this.calls.push(`blockchain ${from}-${to}`);
    this.check();
    return [...this.blocks.keys()].filter((h) => h >= from && h <= to).sort((a, b) => a - b);
  }
  async realmEvents(height: number): Promise<RealmEvent[]> {
    this.calls.push(`block_results ${height}`);
    this.check();
    return this.blocks.get(height) ?? [];
  }
}
