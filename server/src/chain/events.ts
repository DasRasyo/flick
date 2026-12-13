// Realm events from tm2 RPC (`status`, `blockchain`, `block_results`), used
// to learn what really happened to an announced envelope once it is gone:
// the realm emits Claimed / Cancelled / Refunded with attr id=<envelope id>.
//
// Routes verified on gno v1.8.0 (tm2/pkg/bft/rpc/core/routes.go):
//   status                → result.sync_info.latest_block_height
//   blockchain(min,max)   → result.block_metas[].header.{height,num_txs} (≤ 20 per call)
//   block_results(height) → result.results.deliver_tx[].ResponseBase.{Error,Events}
// Realm events are `{"@type":"/tm.Event","type","attrs":[{key,value}],"pkg_path"}`.

import { RpcError, type RpcClient } from "./rpc.js";

export interface RealmEvent {
  type: string;
  attrs: Record<string, string>;
}

/** The node answered with a JSON-RPC error: route missing or data not available (pruned). */
export class RpcUnsupportedError extends Error {}

export interface ChainEvents {
  latestHeight(): Promise<number>;
  /** Heights in [from, to] (inclusive, to - from < 20) that contain transactions. */
  heightsWithTxs(from: number, to: number): Promise<number[]>;
  /** Events this realm emitted in the successful transactions of a block. */
  realmEvents(height: number): Promise<RealmEvent[]>;
}

/** tm2 RPC implementation. */
export class RpcChainEvents implements ChainEvents {
  constructor(
    private readonly rpc: RpcClient,
    private readonly realmPath: string,
  ) {}

  private async result(method: "status" | "blockchain" | "block_results", params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const body = (await this.rpc.call(method, params)) as { result?: unknown; error?: { code?: number; message?: string } };
    if (body?.error) throw new RpcUnsupportedError(`${method}: ${String(body.error.message ?? "rpc error").slice(0, 80)}`);
    if (!body?.result || typeof body.result !== "object") throw new RpcError(`malformed ${method} response`, "network");
    return body.result as Record<string, unknown>;
  }

  async latestHeight(): Promise<number> {
    const r = (await this.result("status", {})) as { sync_info?: { latest_block_height?: unknown } };
    const h = Number(r.sync_info?.latest_block_height);
    if (!Number.isSafeInteger(h) || h < 0) throw new RpcError("malformed status response", "network");
    return h;
  }

  async heightsWithTxs(from: number, to: number): Promise<number[]> {
    const r = (await this.result("blockchain", { minHeight: String(from), maxHeight: String(to) })) as {
      block_metas?: Array<{ header?: { height?: unknown; num_txs?: unknown } }> | null;
    };
    // A lagging RPC may return a shorter range than requested. Do not
    // checkpoint past a missing block or silently lose its payout event.
    if (!Array.isArray(r.block_metas) || r.block_metas.length !== to - from + 1) {
      throw new RpcError("incomplete block range", "network");
    }
    const out: number[] = [];
    const seen = new Set<number>();
    for (const m of r.block_metas) {
      const h = Number(m?.header?.height);
      const count = Number(m?.header?.num_txs ?? NaN);
      if (!Number.isSafeInteger(h) || h < from || h > to || seen.has(h) || !Number.isSafeInteger(count) || count < 0) {
        throw new RpcError("invalid block metadata", "network");
      }
      seen.add(h);
      if (count > 0) out.push(h);
    }
    return out.sort((a, b) => a - b);
  }

  async realmEvents(height: number): Promise<RealmEvent[]> {
    const r = (await this.result("block_results", { height: String(height) })) as {
      height?: unknown;
      results?: { deliver_tx?: Array<{ ResponseBase?: { Error?: unknown; Events?: unknown } }> | null };
    };
    const txs = r.results?.deliver_tx;
    if (Number(r.height) !== height || !Array.isArray(txs) || !txs.length || txs.some(tx => !tx?.ResponseBase)) {
      throw new RpcError("incomplete block results", "network");
    }
    return parseRealmEvents(txs, this.realmPath);
  }
}

/** Realm events of successful transactions (failed txs keep no state, so their events don't count). */
export function parseRealmEvents(
  deliverTx: Array<{ ResponseBase?: { Error?: unknown; Events?: unknown } }>,
  realmPath: string,
): RealmEvent[] {
  const out: RealmEvent[] = [];
  for (const tx of deliverTx) {
    const base = tx?.ResponseBase;
    if (!base || base.Error || !Array.isArray(base.Events)) continue;
    for (const ev of base.Events as Array<Record<string, unknown>>) {
      if (!ev || ev["@type"] !== "/tm.Event" || ev.pkg_path !== realmPath || typeof ev.type !== "string") continue;
      const attrs: Record<string, string> = {};
      if (Array.isArray(ev.attrs)) {
        for (const a of ev.attrs as Array<{ key?: unknown; value?: unknown }>) {
          if (typeof a?.key === "string" && typeof a.value === "string") attrs[a.key] = a.value;
        }
      }
      out.push({ type: ev.type, attrs });
    }
  }
  return out;
}

export type SettledFate = "claimed" | "cancelled" | "refunded";

const FATE_OF_EVENT: Record<string, SettledFate> = { Claimed: "claimed", Cancelled: "cancelled", Refunded: "refunded" };

export type ScanResult =
  | { kind: "found"; fate: SettledFate; height: number }
  /** Every block up to `to` was scanned and nothing matched. */
  | { kind: "none"; to: number }
  /** Budget used up: continue after `scannedTo` in a later pass. */
  | { kind: "partial"; scannedTo: number }
  /** The node can't serve these blocks (route missing or pruned). */
  | { kind: "unsupported" };

/**
 * One tracking pass: shares a block cache and an RPC-call budget between all
 * envelopes scanned in that pass, so the work per pass is bounded.
 */
export class FateScan {
  private readonly blocks = new Map<number, RealmEvent[]>();
  private readonly withTxs = new Map<string, number[]>(); // "start-end" → heights with txs
  calls = 0;

  constructor(
    private readonly events: ChainEvents,
    private readonly budget: number,
  ) {}

  get exhausted(): boolean {
    return this.calls >= this.budget;
  }

  // `to` is the same for every envelope of a pass (the height at its start).
  private async window(start: number, end: number): Promise<number[]> {
    const key = `${start}-${end}`;
    const hit = this.withTxs.get(key);
    if (hit) return hit;
    this.calls++;
    const hs = await this.events.heightsWithTxs(start, end);
    this.withTxs.set(key, hs);
    return hs;
  }

  private async block(h: number): Promise<RealmEvent[]> {
    const hit = this.blocks.get(h);
    if (hit) return hit;
    this.calls++;
    const evs = await this.events.realmEvents(h);
    this.blocks.set(h, evs);
    return evs;
  }

  /**
   * Looks for the event that settled `envelopeId` in heights (from, to].
   * Network errors are thrown (retry next pass); JSON-RPC errors → unsupported.
   */
  async find(envelopeId: number, from: number, to: number): Promise<ScanResult> {
    const id = String(envelopeId);
    let done = from; // everything ≤ done has been checked
    try {
      while (done < to) {
        // Windows of 20 aligned to 1, 21, 41, … so envelopes share the cache.
        const start = Math.floor(done / 20) * 20 + 1;
        const end = Math.min(to, start + 19);
        if (this.exhausted && !this.withTxs.has(`${start}-${end}`)) return { kind: "partial", scannedTo: done };
        const hs = (await this.window(start, end)).filter((h) => h > done && h <= end);
        for (const h of hs) {
          if (this.exhausted && !this.blocks.has(h)) return { kind: "partial", scannedTo: h - 1 };
          for (const ev of await this.block(h)) {
            const fate = FATE_OF_EVENT[ev.type];
            if (fate && ev.attrs.id === id) return { kind: "found", fate, height: h };
          }
        }
        done = end;
      }
    } catch (e) {
      if (e instanceof RpcUnsupportedError) return { kind: "unsupported" };
      throw e;
    }
    return { kind: "none", to };
  }
}
