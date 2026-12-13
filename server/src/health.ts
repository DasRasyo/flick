// Gas balances of the server's two keys, cached so /api/health never runs
// gnokey per call (key addresses are cached in GnokeyClient) and queries the
// chain at most every few seconds.

import fs from "node:fs";
import type { Role, TxOptions, TxSender } from "./chain/types.js";
import { TxError } from "./chain/types.js";
import type { Logger } from "./log.js";

export interface Funds {
  relayer: string | null;
  attester: string | null;
  relayerBalance: number | null; // ugnot; null when unknown
  attesterBalance: number | null;
  minGasBalance: number;
  /**
   * Roles whose key is below the minimum, has no account or is missing from
   * the keybase. The attester only counts when the server binds (BIND_SECRET set).
   */
  low: Role[];
  /**
   * Roles whose balance could not be read (chain unreachable): not reported as
   * low (that would send operators to fund keys that may be fine), but the
   * server is not healthy either.
   */
  unknown: Role[];
}

export class FundsMonitor {
  private cache: { at: number; value: Funds } | null = null;
  private inflight: Promise<Funds> | null = null;

  constructor(
    private readonly tx: Pick<TxSender, "address">,
    private readonly balanceOf: (addr: string) => Promise<bigint>,
    readonly minGasBalance: bigint,
    private readonly cacheMs = 10_000,
    private readonly now: () => number = Date.now,
    /** Whether a missing/low attester key makes the server unhealthy (BIND_SECRET set). */
    private readonly requireAttester = true,
  ) {}

  async funds(opts: { fresh?: boolean } = {}): Promise<Funds> {
    if (!opts.fresh && this.cache && this.now() - this.cache.at < this.cacheMs) return this.cache.value;
    if (this.inflight) return this.inflight;
    this.inflight = this.load().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async load(): Promise<Funds> {
    // A key that is not in the keybase counts as low (it can't pay gas); one
    // whose lookup failed (gnokey list unreadable) as unknown.
    const look = (role: Role) =>
      this.tx.address(role).then(
        (a) => ({ addr: a, failed: false }),
        () => ({ addr: null, failed: true }),
      );
    const [r, a] = await Promise.all([look("relayer"), look("attester")]);
    const relayer = r.addr;
    const attester = a.addr;
    const bal = async (x: string | null) => (x ? this.balanceOf(x).catch(() => null) : null);
    const [rb, ab] = await Promise.all([bal(relayer), bal(attester)]);
    const low: Role[] = [];
    const unknown: Role[] = [];
    const check = (role: Role, k: { addr: string | null; failed: boolean }, b: bigint | null) => {
      if (k.failed) unknown.push(role);
      else if (k.addr === null || (b !== null && b < this.minGasBalance)) low.push(role);
      else if (b === null) unknown.push(role);
    };
    check("relayer", r, rb);
    if (this.requireAttester) check("attester", a, ab);
    const value: Funds = {
      relayer,
      attester,
      relayerBalance: rb === null ? null : Number(rb),
      attesterBalance: ab === null ? null : Number(ab),
      minGasBalance: Number(this.minGasBalance),
      low,
      unknown,
    };
    this.cache = { at: this.now(), value };
    return value;
  }
}

/** True when `p` is a regular file this process may execute (GNOKEY_PATH). */
export function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** gnokey output when the keybase password is wrong (or the key can't sign). */
export function isSigningFailure(msg: string): boolean {
  return /invalid account password|unable to sign/i.test(msg);
}

export type SigningStatus = "ok" | "failed" | "unknown";

/**
 * Proves that `role` can sign: gnokey signs even a `-simulate only` call
 * (after reading the account from the chain), so a dry run of ClaimLink on
 * envelope 0 (which the realm always refuses, nothing is broadcast) fails with
 * "invalid account password" when GNOKEY_PASSWORD is wrong.
 * "ok": signed (the realm's refusal is expected); "failed": the key could not
 * sign; "unknown": gnokey stopped before signing (chain unreachable, account
 * not on chain yet, timeout).
 */
export async function checkSigning(tx: TxSender, role: Role, addr: string, timeoutMs = 20_000): Promise<{ status: SigningStatus; reason?: string }> {
  // The gnokey process itself is killed a little before the overall timeout
  // (GnokeyClient reads execTimeoutMs; it never exceeds TX_TIMEOUT_MS).
  const opts: TxOptions & { execTimeoutMs?: number } = { background: true, execTimeoutMs: Math.max(1000, timeoutMs - 5_000) };
  try {
    await withTimeout(tx.simulate(role, "ClaimLink", ["0", addr, "00"], opts), timeoutMs, "signing check timed out");
    return { status: "ok" };
  } catch (e) {
    if (e instanceof TxError) {
      if (e.vmPanic) return { status: "ok" };
      if (isSigningFailure(e.chainMessage)) return { status: "failed", reason: e.chainMessage.slice(0, 300) };
      return { status: "unknown", reason: e.chainMessage.slice(0, 300) };
    }
    return { status: "unknown", reason: firstLine(e) };
  }
}

function firstLine(e: unknown): string {
  return e instanceof Error ? e.message.split("\n")[0]!.slice(0, 300) : "error";
}

/** Rejects with `msg` when `p` has not settled within `ms` (p keeps running). */
export async function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compares the node's chain id (RPC `status`) with CHAIN_ID. A wrong CHAIN_ID
 * passes every dry run (simulation does not verify signatures) and then makes
 * every broadcast fail, so a mismatch is "failed"; an unreachable or
 * malformed node is "unknown" (retried).
 */
export async function checkChainId(
  rpc: { network(): Promise<string> },
  expected: string,
  timeoutMs = 15_000,
): Promise<{ status: SigningStatus; network?: string; reason?: string }> {
  try {
    const network = await withTimeout(rpc.network(), timeoutMs, "chain id check timed out");
    return network === expected ? { status: "ok", network } : { status: "failed", network };
  } catch (e) {
    return { status: "unknown", reason: firstLine(e) };
  }
}

export interface StartupCheckDeps {
  tx: TxSender;
  rpc: { network(): Promise<string> };
  chainId: string;
  /** Keys the server needs: the relayer always, the attester only with a bot. */
  roles: Role[];
  /** CHAIN_ID names a public network: a missing needed key is fatal. */
  production: boolean;
  keyName: (role: Role) => string;
  log: Logger;
  /** Per-check timeout (address lookup + dry run together). */
  timeoutMs?: number;
}

export type StartupCheckResult = { done: true } | { done: false } | { fatal: string; fields: Record<string, unknown> };

/**
 * Startup checks that need the chain or the keybase: the node's chain id, then
 * for each needed key that it is in the keybase and that gnokey can sign with
 * it (wrong GNOKEY_PASSWORD). Call run() until it returns done (each
 * conclusive check is not repeated); `fatal` means the server cannot work
 * with this configuration. Anything inconclusive (chain unreachable, keybase
 * locked or unreadable, account not on chain yet, timeout) is retried.
 */
export class StartupChecks {
  private readonly pending: Set<"chain" | Role>;

  constructor(private readonly d: StartupCheckDeps) {
    this.pending = new Set<"chain" | Role>(["chain", ...d.roles]);
  }

  async run(): Promise<StartupCheckResult> {
    const { d } = this;
    const timeoutMs = d.timeoutMs ?? 20_000;
    if (this.pending.has("chain")) {
      const c = await checkChainId(d.rpc, d.chainId, timeoutMs);
      if (c.status === "failed") {
        return {
          fatal: "CHAIN_ID does not match the chain at RPC_URL: every transaction would be refused",
          fields: { chainId: d.chainId, network: c.network },
        };
      }
      if (c.status === "ok") this.pending.delete("chain");
      else d.log.warn("chain id check inconclusive, retrying in 30 s", { reason: c.reason });
    }
    for (const role of d.roles) {
      if (!this.pending.has(role)) continue;
      const key = d.keyName(role);
      let addr: string | null;
      try {
        addr = await withTimeout(d.tx.address(role), timeoutMs, "key lookup timed out");
      } catch (e) {
        d.log.warn("key lookup failed, retrying in 30 s", { role, key, reason: firstLine(e) });
        continue;
      }
      if (!addr) {
        // A typo in the key name or the wrong keybase folder.
        if (d.production) {
          return { fatal: "key not found in the keybase (check the key name and GNOKEY_HOME)", fields: { role, key } };
        }
        d.log.warn("key not found in the keybase", { role, key });
        this.pending.delete(role);
        continue;
      }
      const r = await checkSigning(d.tx, role, addr, timeoutMs);
      if (r.status === "failed") {
        return { fatal: "gnokey cannot sign with this key: check GNOKEY_PASSWORD (keybase password)", fields: { role, key, reason: r.reason } };
      }
      if (r.status === "ok") this.pending.delete(role);
      else d.log.warn("signing check inconclusive, retrying in 30 s", { role, reason: r.reason });
    }
    return this.pending.size === 0 ? { done: true } : { done: false };
  }
}
