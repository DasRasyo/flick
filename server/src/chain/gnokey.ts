// Transactions through the pinned `gnokey` binary (v1.8.0). Keys stay in the
// gnokey keybase; the server only passes the keybase password on stdin.
//
// Every call is simulated first (`-simulate only`); only if that succeeds is
// it broadcast with gas-wanted = simulated gas × multiplier (default 1.15) and
// gas-fee = ceil(gas-wanted × gas price). Relayed calls pass the relay fee(s)
// they earn as `maxFee`: if the fee for that gas-wanted is above it, gas-wanted
// is lowered to floor(maxFee / price) as long as that is still ≥ simulated ×
// 1.05 (PROFIT_MARGIN), else nothing is broadcast (FeeCapError). See planGas. All gnokey work goes through one
// bounded priority queue (see util/queue.ts): Bind (attester) first, then
// user-facing relayer work, then keeper/background work; relayer work is
// refused with BusyError when 20 jobs are already waiting (Bind: 40).

import { execFile } from "node:child_process";
import type { Logger } from "../log.js";
import { silentLogger } from "../log.js";
import { PRIORITY, PriorityQueue } from "../util/queue.js";
import type { RpcClient } from "./rpc.js";
import {
  DeadlineError,
  FeeCapError,
  GasPriceTooHighError,
  isUnknownOutcome,
  TxError,
  type Role,
  type SendOptions,
  type SimResult,
  type TxOptions,
  type TxResult,
  type TxSender,
} from "./types.js";

export type GasPrice = { amount: bigint; gas: bigint };

/** Attester jobs waiting at which a new Bind gets BusyError. */
export const ATTESTER_MAX_WAITING = 40;

/** Least gas-wanted we ever broadcast with, and the profitability margin: simulated × 1.05. */
export const PROFIT_MARGIN_PCT = 105n;

/** Fee in ugnot for `gasWanted` at `price`: ceil(gasWanted × price), at least 1. */
export function feeAt(gasWanted: bigint | number, price: GasPrice): bigint {
  const fee = (BigInt(gasWanted) * price.amount + price.gas - 1n) / price.gas;
  return fee < 1n ? 1n : fee;
}

/** ceil(gasUsed × 1.05): the smallest gas-wanted we broadcast with. */
export function minGasWanted(gasUsed: number): bigint {
  return (BigInt(gasUsed) * PROFIT_MARGIN_PCT + 99n) / 100n;
}

/** ceil(gasUsed × multiplier), the multiplier rounded to hundredths. */
export function gasWantedFor(gasUsed: number, multiplier: number): bigint {
  const m100 = BigInt(Math.round(multiplier * 100));
  return (BigInt(gasUsed) * m100 + 99n) / 100n;
}

/**
 * Gas-wanted and fee for a broadcast. Without `maxFee`: simulated ×
 * multiplier. With `maxFee` (relay fee(s) earned) and that fee above it:
 * gas-wanted = floor(maxFee / price) if that is still ≥ simulated × 1.05
 * (so the fee stays ≤ maxFee), else null (do not broadcast).
 */
export function planGas(gasUsed: number, price: GasPrice, multiplier: number, maxFee?: bigint): { gasWanted: bigint; fee: bigint } | null {
  const gasWanted = gasWantedFor(gasUsed, multiplier);
  const fee = feeAt(gasWanted, price);
  if (maxFee === undefined || fee <= maxFee) return { gasWanted, fee };
  if (price.amount === 0n || maxFee < 1n) return null;
  const capped = (maxFee * price.gas) / price.amount;
  if (capped < minGasWanted(gasUsed)) return null;
  const g = capped < gasWanted ? capped : gasWanted;
  return { gasWanted: g, fee: feeAt(g, price) };
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Killed by the timeout (or a signal): no answer, the outcome is unknown. */
  timedOut?: boolean;
}
export type ExecFn = (file: string, args: string[], stdin: string, timeoutMs: number) => Promise<ExecResult>;

export const defaultExec: ExecFn = (file, args, stdin, timeoutMs) =>
  new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) {
          const c = (err as { code?: unknown }).code;
          code = typeof c === "number" && c !== 0 ? c : 1;
        }
        const killed = Boolean(err && ((err as { killed?: boolean }).killed || (err as { signal?: unknown }).signal));
        resolve({ code, stdout: String(stdout), stderr: String(stderr) + (err && !stderr ? err.message : ""), timedOut: killed });
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(stdin);
  });

// gnokey prints plain JSON events (without the RPC's @type field).
function cliEvents(out: string): unknown {
  const line = /^EVENTS:[ \t]*(\[.*\])$/m.exec(out)?.[1];
  if (line) {
    try { return JSON.parse(line); } catch { /* no usable events */ }
  }
}

function eventAttrs(events: unknown, realm: string, type: string, handle?: string): Record<string, string>[] | undefined {
  if (!Array.isArray(events)) return;
  try {
    return events.filter(e => e.pkg_path === realm && e.type === type)
      .map(e => Object.fromEntries(e.attrs.map((a: { key: string; value: string }) => [a.key, a.value])))
      .filter(a => handle === undefined || a.handle === handle);
  } catch {
    return;
  }
}

function bindPayout(events: unknown, realm: string, handle: string, address: string): TxResult["bindPayout"] {
  const rows = eventAttrs(events, realm, "Bound", handle);
  const event = rows?.[0];
  if (!event || rows?.length !== 1 || event.address !== address ||
      !/^[0-5]$/.test(event.delivered ?? "") || !/^(0|[1-9]\d*)$/.test(event.deliveredAmount ?? "")) return;
  const count = Number(event.delivered);
  const amount = Number(event.deliveredAmount);
  if (!Number.isSafeInteger(amount) || (count === 0) !== (amount === 0)) return;
  return { count, amount };
}

export interface ParsedOutput {
  ok: boolean;
  gasUsed: number | null;
  height: number | null;
  txHash: string | null;
  returned: string | null;
  storageDelta: number | null;
  storageFee: bigint | null;
  error: string | null;
}

/** Parses gnokey `maketx call` output (stdout and stderr concatenated). */
export function parseGnokeyOutput(out: string): ParsedOutput {
  const num = (re: RegExp): number | null => {
    const m = re.exec(out);
    return m ? Number(m[1]) : null;
  };
  const hasError = out.includes("--= Error =--");
  const ok = /^OK!\s*$/m.test(out) && !hasError;
  const hash = /^TX HASH:[ \t]*(\S+)[ \t]*$/m.exec(out);
  const fee = /^STORAGE FEE:\s*(-?\d+)ugnot/m.exec(out);
  let returned: string | null = null;
  const okIdx = out.search(/^OK!\s*$/m);
  if (okIdx > 0) {
    const vals = out
      .slice(0, okIdx)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^\(.*\)$/.test(l));
    if (vals.length) returned = vals.join("\n");
  }
  return {
    ok,
    gasUsed: num(/^GAS USED:\s*(\d+)/m),
    height: num(/^HEIGHT:\s*(\d+)/m),
    txHash: hash ? hash[1]! : null,
    returned,
    storageDelta: num(/^STORAGE DELTA:\s*(-?\d+) bytes/m),
    storageFee: fee ? BigInt(fee[1]!) : null,
    error: ok ? null : extractError(out),
  };
}

/** Pulls the human-readable reason out of a gnokey/tm2 error dump. */
export function extractError(out: string): string {
  const pick = (re: RegExp) => re.exec(out)?.[1]?.trim();
  const msg =
    pick(/VM panic: ([^\n]+)/) ??
    pick(/^panic: ([^\n]+)/m) ??
    pick(/--= Error =--\s*\nData: ([^\n]+)/) ??
    pick(/^Error: ([^\n]+)/m) ??
    out
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && l !== "Enter password.") ??
    "unknown error";
  return msg.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
}

export interface GnokeyOptions {
  gnokeyPath: string;
  home: string;
  password: string;
  chainId: string;
  remote: string;
  realmPath: string;
  keys: Record<Role, string>;
  gasPrice: { amount: bigint; gas: bigint };
  gasMultiplier: number;
  simulateGasCap: number;
  timeoutMs: number;
  /** Relayer jobs waiting at which new relayer work gets BusyError (default 20). */
  maxQueued?: number;
  /**
   * Highest gas price the server pays (MAX_GAS_PRICE_UGNOT_PER_1000, as a
   * fraction). Above it nothing is broadcast. Omitted: no limit.
   */
  maxGasPrice?: { amount: bigint; gas: bigint };
}

/**
 * `gnokey list` could not be read (non-zero exit, keybase locked by another
 * gnokey, output that is not a key listing): whether the key exists is
 * unknown. Distinct from address() returning null (listing read, key absent).
 */
export class KeyLookupError extends Error {
  constructor(readonly reason: string) {
    super(`keybase lookup failed: ${reason}`);
    this.name = "KeyLookupError";
  }
}

/** Extra options of GnokeyClient.simulate (on top of TxOptions). */
export interface GnokeySimOptions extends TxOptions {
  /** gnokey exec timeout for this dry run (default: TX_TIMEOUT_MS). */
  execTimeoutMs?: number;
}

/** One `gnokey list` line: "0. name (local) - addr: g1… pub: …". */
const KEY_LINE_RE = /^\d+\.\s+(\S+)\s+\([^)]*\)\s+-\s+addr:\s+(g1[0-9a-z]+)/;

/** gnokey output when another gnokey process holds the keybase lock. */
function isKeybaseLocked(out: string): boolean {
  return /resource temporarily unavailable|database is locked/i.test(out);
}

/** gnokey output that comes from the realm refusing the call (deterministic). */
export function isVmPanic(out: string): boolean {
  return /VM panic/.test(out);
}

function transportFailure(reason: string): boolean {
  return /connection refused|no such host|network is unreachable|post failed|bad gateway|service unavailable|too many requests|HTTP (?:429|5\d\d)/i.test(reason);
}

export class GnokeyClient implements TxSender {
  private readonly queue: PriorityQueue;
  private priceCache: { at: number; value: { amount: bigint; gas: bigint } } | null = null;
  private addrCache = new Map<string, string>();
  private addrMiss = new Map<string, number>(); // key name → time of the last lookup that did not list it
  private listErr: { at: number; err: KeyLookupError } | null = null; // last unreadable listing (kept 10 s)

  constructor(
    private readonly opts: GnokeyOptions,
    private readonly rpc: RpcClient | null,
    private readonly exec: ExecFn = defaultExec,
    private readonly log: Logger = silentLogger,
  ) {
    this.queue = new PriorityQueue(opts.maxQueued ?? 20);
  }

  /** Jobs waiting for the keybase (for tests and health). */
  get queued(): number {
    return this.queue.waitingCount;
  }

  private enqueue<T>(role: Role, opts: SendOptions | undefined, fn: () => Promise<T>): Promise<T> {
    // Attester work goes first but is bounded too (a larger cap: binds are
    // single-use and rate limited), so a flood of Bind attempts can't grow the
    // queue without end or starve relayer work forever.
    const signal = opts?.signal;
    const onStart = opts?.onStart;
    // A caller that gave up (deadline) must not have its job run late: the queue
    // takes it out as soon as the signal is aborted (it no longer counts against the cap).
    const job =
      signal || onStart
        ? () => {
            if (signal?.aborted) return Promise.reject(new DeadlineError());
            onStart?.();
            return fn();
          }
        : fn;
    const q = { capped: true, signal, abortError: () => new DeadlineError() };
    if (role === "attester") return this.queue.run(PRIORITY.high, job, { ...q, max: ATTESTER_MAX_WAITING });
    const prio = opts?.background ? PRIORITY.background : opts?.simulated ? PRIORITY.send : PRIORITY.normal;
    // The send half of a claim is not capped: it follows a simulation that
    // already held a slot (at most one send per simulation), and refusing it
    // when later simulations filled the queue would throw away a claim that
    // is ready to go — exactly the slow-chain case the send priority is for.
    if (prio === PRIORITY.send) return this.queue.run(prio, job, { signal, abortError: q.abortError });
    return this.queue.run(prio, job, q);
  }

  /** Effective gas price: the higher of the configured and the chain's. */
  async gasPrice(): Promise<{ amount: bigint; gas: bigint }> {
    const cfg = this.opts.gasPrice;
    if (!this.rpc) return cfg;
    if (this.priceCache && Date.now() - this.priceCache.at < 60_000) return this.priceCache.value;
    let value = cfg;
    try {
      const r = await this.rpc.abciQuery("auth/gasprice", "");
      if (!r.error && r.data) {
        const j = JSON.parse(r.data.toString("utf8")) as { gas?: string; price?: string };
        const m = /^(\d+)ugnot$/.exec(j.price ?? "");
        if (m && j.gas && /^\d+$/.test(j.gas) && BigInt(j.gas) > 0n) {
          const chain = { amount: BigInt(m[1]!), gas: BigInt(j.gas) };
          if (chain.amount * cfg.gas > cfg.amount * chain.gas) value = chain;
        }
      }
    } catch (e) {
      this.log.debug("gas price query failed, using configured price", { err: (e as Error).message });
    }
    this.priceCache = { at: Date.now(), value };
    return value;
  }

  /** True while the effective gas price is above `maxGasPrice`. */
  async gasPriceTooHigh(): Promise<boolean> {
    return this.opts.maxGasPrice ? this.exceedsPriceLimit(await this.gasPrice()) : false;
  }

  private exceedsPriceLimit(price: GasPrice): boolean {
    const max = this.opts.maxGasPrice;
    return !!max && price.amount * max.gas > max.amount * price.gas;
  }

  private async checkedPrice(func: string): Promise<GasPrice> {
    const price = await this.gasPrice();
    if (this.exceedsPriceLimit(price)) {
      this.log.warn("gas price above MAX_GAS_PRICE_UGNOT_PER_1000: not broadcasting", {
        func,
        price: `${price.amount}ugnot/${price.gas}gas`,
      });
      throw new GasPriceTooHighError(price);
    }
    return price;
  }

  gasWantedFor(gasUsed: number): number {
    return Number(gasWantedFor(gasUsed, this.opts.gasMultiplier));
  }

  async feeForGas(gasWanted: number): Promise<bigint> {
    return feeAt(gasWanted, await this.gasPrice());
  }

  /** Profitability threshold: fee for simulated gas × 1.05 (not the broadcast multiplier). */
  async minFeeForSimulated(gasUsed: number): Promise<bigint> {
    return feeAt(minGasWanted(gasUsed), await this.gasPrice());
  }

  private baseArgs(func: string, args: string[]): string[] {
    const a = ["maketx", "call", "-pkgpath", this.opts.realmPath, "-func", func];
    for (const x of args) a.push("-args", x);
    return a;
  }

  private tailArgs(role: Role, remote: string): string[] {
    return [
      "-broadcast",
      "-chainid",
      this.opts.chainId,
      "-remote",
      remote,
      "-home",
      this.opts.home,
      "-insecure-password-stdin",
      this.opts.keys[role],
    ];
  }

  // Only called while holding the queue (see enqueue).
  private run(args: string[], timeoutMs = this.opts.timeoutMs): Promise<ExecResult> {
    return this.exec(this.opts.gnokeyPath, args, this.opts.password + "\n", timeoutMs);
  }

  private async simulateUnlocked(role: Role, func: string, args: string[], execTimeoutMs?: number): Promise<SimResult> {
    const cap = this.opts.simulateGasCap;
    const fee = await this.feeForGas(cap);
    const pool = this.rpc?.pool;
    const budget = Math.min(execTimeoutMs ?? this.opts.timeoutMs, this.opts.timeoutMs);
    const until = Date.now() + budget;
    // Only the dry run can move to another node. All attempts share one deadline.
    for (;;) {
      const remote = pool ? await pool.select(until) : this.opts.remote;
      const left = pool ? until - Date.now() : budget;
      if (left <= 0) throw new DeadlineError();
      const r = await this.run(
        [...this.baseArgs(func, args), "-gas-wanted", String(cap), "-gas-fee", `${fee}ugnot`, "-simulate", "only", ...this.tailArgs(role, remote)],
        pool ? Math.min(left, 12_000) : left,
      );
      const out = r.stdout + "\n" + r.stderr;
      const p = parseGnokeyOutput(out);
      if (r.code === 0 && p.ok && p.gasUsed !== null) return { gasUsed: p.gasUsed, returned: p.returned };
      const reason = p.error ?? "simulation failed";
      const panic = isVmPanic(out);
      if (pool && !panic && (r.timedOut || isUnknownOutcome(reason) || transportFailure(reason))) {
        pool.failed(remote);
        if (Date.now() < until) continue;
      }
      throw new TxError(`${func} simulation failed: ${reason}`, "simulate", reason, panic);
    }
  }

  /** An interrupted CLI may still have printed the hash. Confirm both the hash and the realm event. */
  private async recover(hash: string, func: string, args: string[], gasWanted: number, fee: bigint,
    sim: SimResult): Promise<TxResult | undefined> {
    const receipt = await this.rpc?.receipt(hash).catch(() => undefined);
    if (!receipt || receipt.base.Error !== null) return;
    const events = receipt.base.Events;
    const realm = this.opts.realmPath;
    const result: TxResult = {
      txHash: hash, height: receipt.height, gasWanted, fee, returned: null,
      gasUsed: Number.isSafeInteger(receipt.gasUsed) && receipt.gasUsed >= 0 ? receipt.gasUsed : sim.gasUsed,
    };
    switch (func) {
      case "Bind":
        result.bindPayout = bindPayout(events, realm, args[0]!, args[1]!);
        if (!result.bindPayout) return;
        break;
      case "ClaimLink":
        if (!eventAttrs(events, realm, "Claimed")?.some(a => a.id === args[0] && a.to === args[1])) return;
        break;
      case "ClaimPending": {
        const ids = eventAttrs(events, realm, "Claimed", args[0])?.map(a => Number(a.id));
        if (!ids?.length || ids.length > Number(args[1]) || ids.some(id => !Number.isSafeInteger(id) || id < 1)) return;
        result.claimedIds = ids;
        break;
      }
      case "Refund":
        if (!eventAttrs(events, realm, "Refunded")?.some(a => a.id === args[0])) return;
        break;
      default: return;
    }
    return result;
  }

  simulate(role: Role, func: string, args: string[], opts?: GnokeySimOptions): Promise<SimResult> {
    return this.enqueue(role, opts, () => this.simulateUnlocked(role, func, args, opts?.execTimeoutMs));
  }

  send(role: Role, func: string, args: string[], opts?: SendOptions): Promise<TxResult> {
    return this.enqueue(role, opts, async () => {
      // Skip expensive dry runs during a spike. The cached price may expire
      // during simulation, so also check the exact price used to plan the fee.
      if (!opts?.simulated && this.opts.maxGasPrice) await this.checkedPrice(func);
      const sim = opts?.simulated ?? (await this.simulateUnlocked(role, func, args));
      const price = await this.checkedPrice(func);
      const plan = planGas(sim.gasUsed, price, this.opts.gasMultiplier, opts?.maxFee);
      if (!plan) {
        const minFee = feeAt(minGasWanted(sim.gasUsed), price);
        this.log.info("gas fee above the relay fee: not broadcasting", { func, maxFee: String(opts?.maxFee), minFee: minFee.toString() });
        throw new FeeCapError(opts?.maxFee ?? 0n, minFee);
      }
      const gasWanted = Number(plan.gasWanted);
      const fee = plan.fee;
      // -simulate test: gnokey re-simulates with the final gas and refuses to
      // broadcast if the state changed and the call would now fail.
      const pool = this.rpc?.pool;
      const remote = pool ? await pool.select() : this.opts.remote;
      await opts?.beforeBroadcast?.();
      if (opts?.signal?.aborted) throw new DeadlineError();
      const r = await this.run([
        ...this.baseArgs(func, args),
        "-gas-wanted",
        String(gasWanted),
        "-gas-fee",
        `${fee}ugnot`,
        "-simulate",
        "test",
        ...this.tailArgs(role, remote),
      ]);
      const out = r.stdout + "\n" + r.stderr;
      const p = parseGnokeyOutput(out);
      if (r.code !== 0 || !p.ok || !p.txHash || p.height === null) {
        const reason = p.error ?? "broadcast failed";
        const panic = isVmPanic(out);
        // No clear answer (killed by the timeout, transport timeout/reset): it may still be committed.
        const unknown = !panic && (r.timedOut === true || isUnknownOutcome(reason) ||
          !!pool && (transportFailure(reason) || r.code === 0 || !!p.txHash));
        if (unknown) {
          // Never retry a broadcast. Look up its receipt through another healthy node.
          if (r.timedOut || isUnknownOutcome(reason) || transportFailure(reason)) pool?.failed(remote);
          if (p.txHash) {
            const recovered = await this.recover(p.txHash, func, args, gasWanted, fee, sim);
            if (recovered) return recovered;
          }
        }
        throw new TxError(`${func} broadcast failed: ${reason}`, "broadcast", reason, panic, unknown);
      }
      const events = cliEvents(out);
      this.log.info("tx committed", { func, role, txHash: p.txHash, height: p.height, gasUsed: p.gasUsed, fee: fee.toString() });
      return {
        claimedIds: func === "ClaimPending" ? eventAttrs(events, this.opts.realmPath, "Claimed", args[0]!)?.map(a => Number(a.id)) : undefined,
        bindPayout: func === "Bind" ? bindPayout(events, this.opts.realmPath, args[0]!, args[1]!) : undefined,
        txHash: p.txHash,
        height: p.height,
        gasUsed: p.gasUsed ?? sim.gasUsed,
        gasWanted,
        fee,
        returned: p.returned,
      };
    });
  }

  /**
   * Looks up a key's address in the keybase (no password needed). Returns
   * null only when the listing was read and has no key of that name; throws
   * KeyLookupError when the listing could not be read (gnokey failed, keybase
   * locked by another gnokey even after one retry, output that is not a key
   * listing). Found addresses are cached for good; a miss is remembered for
   * 60 s and a failed listing for 10 s, so health checks never run gnokey on
   * every call.
   */
  async address(role: Role): Promise<string | null> {
    const name = this.opts.keys[role];
    const hit = this.addrCache.get(name);
    if (hit) return hit;
    const missAt = this.addrMiss.get(name);
    if (missAt !== undefined && Date.now() - missAt < 60_000) return null;
    if (this.listErr && Date.now() - this.listErr.at < 10_000) throw this.listErr.err;
    let keys: Map<string, string>;
    try {
      keys = await this.queue.run(PRIORITY.high, () => this.listKeys());
    } catch (e) {
      const err = e instanceof KeyLookupError ? e : new KeyLookupError((e as Error).message);
      this.listErr = { at: Date.now(), err };
      throw err;
    }
    this.listErr = null;
    const addr = keys.get(name) ?? null;
    if (addr) {
      this.addrCache.set(name, addr);
      this.addrMiss.delete(name);
    } else {
      this.addrMiss.set(name, Date.now()); // retried after 60 s (keybase may be fixed later)
    }
    return addr;
  }

  // Only called while holding the queue.
  /** Public services each get a dedicated keybase with a single online key. */
  async isolatedAddress(role: Role): Promise<string> {
    const keys = await this.listKeys();
    const address = keys.get(this.opts.keys[role]);
    if (!address || keys.size !== 1) throw new Error("Expected a dedicated keybase for " + role);
    return address;
  }

  private async listKeys(): Promise<Map<string, string>> {
    const list = () => this.exec(this.opts.gnokeyPath, ["list", "-home", this.opts.home], "", 15_000);
    let r = await list();
    if (r.code !== 0 && isKeybaseLocked(r.stdout + "\n" + r.stderr)) {
      // Another gnokey (e.g. an operator's CLI) holds the keybase lock: try once more.
      await new Promise((res) => setTimeout(res, 500));
      r = await list();
    }
    const out = r.stdout + "\n" + r.stderr;
    if (r.code !== 0) throw new KeyLookupError(r.timedOut ? "gnokey list timed out" : `gnokey list failed: ${extractError(out)}`);
    const keys = new Map<string, string>();
    const lines = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const m = KEY_LINE_RE.exec(line);
      if (m) keys.set(m[1]!, m[2]!);
    }
    // An empty keybase lists nothing; anything else must be key lines (a wrong
    // GNOKEY_PATH such as /bin/echo exits 0 with other output).
    if (lines.length > 0 && keys.size === 0) throw new KeyLookupError("gnokey list printed no key lines (is GNOKEY_PATH gnokey?)");
    return keys;
  }
}
