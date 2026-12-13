// JSON-RPC client for a Gno.land (tm2) node: abci_query and status.

import { RpcPool, type RpcRead } from "./rpc-pool.js";

export class RpcError extends Error {
  constructor(
    message: string,
    readonly kind: "network" | "query",
  ) {
    super(message);
  }
}

export interface AbciResult {
  data: Buffer | null; // decoded ResponseBase.Data
  error: string | null; // ResponseBase.Error value, if any
  raw: unknown; // the whole JSON-RPC response body
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class RpcClient {
  private id = 0;
  private active?: RpcPool;

  get pool() { return this.active; }

  constructor(
    readonly url: string,
    private readonly fetchFn: FetchLike = fetch as unknown as FetchLike,
    private readonly timeoutMs = 10_000,
  ) {}

  // Swap atomically only after a usable endpoint answers on the intended chain.
  async useProviders(chainId: string, urls: string[]): Promise<void> {
    const candidate = new RpcPool(urls, chainId, this.request.bind(this));
    await candidate.select();
    this.active = candidate;
  }

  async call(method: RpcRead, params: Record<string, unknown>): Promise<unknown> {
    if (!this.active) return this.request(this.url, method, params, this.timeoutMs);
    try {
      return await this.active.read(method, params, this.timeoutMs);
    } catch {
      throw new RpcError("no synchronized RPC for " + method, "network");
    }
  }

  /** Never infer a successful broadcast from an index miss or an unrelated receipt. */
  async receipt(hash: string) {
    if (!/^[A-Za-z0-9+/]{43}=$/.test(hash) || Buffer.from(hash, "base64").toString("base64") !== hash) {
      throw new RpcError("invalid transaction hash", "query");
    }
    const body = await this.call("tx", { hash }) as { result?: {
      hash?: string; height?: string; tx_result?: { GasUsed?: string; ResponseBase?: {
        Error: unknown; Events: unknown; Data: string | null;
      } };
    } };
    const result = body?.result;
    const height = Number(result?.height);
    const base = result?.tx_result?.ResponseBase;
    if (result?.hash !== hash || !Number.isSafeInteger(height) || height <= 0 || !base || !("Error" in base)) {
      throw new RpcError("unconfirmed transaction", "query");
    }
    return { hash, height, base, gasUsed: Number(result.tx_result?.GasUsed) };
  }

  private async request(url: string, method: RpcRead, params: Record<string, unknown>, timeout: number): Promise<unknown> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
        signal: ctl.signal,
      });
      if (!res.ok) throw new RpcError(`rpc http ${res.status}`, "network");
      return await res.json();
    } catch (e) {
      if (e instanceof RpcError) throw e;
      throw new RpcError(`rpc unreachable: ${(e as Error).message}`, "network");
    } finally {
      clearTimeout(timer);
    }
  }

  async abciQuery(path: string, data: string | Buffer): Promise<AbciResult> {
    const b64 = (typeof data === "string" ? Buffer.from(data, "utf8") : data).toString("base64");
    const body = (await this.call("abci_query", { path, data: b64 })) as {
      result?: { response?: { ResponseBase?: { Data?: string | null; Error?: { value?: string } | null } } };
      error?: { message?: string; data?: string };
    };
    if (body?.error) throw new RpcError(`rpc error: ${body.error.message ?? "unknown"}`, "network");
    const base = body?.result?.response?.ResponseBase;
    if (!base) throw new RpcError("malformed abci_query response", "network");
    const err = base.Error ? String(base.Error.value ?? "query failed") : null;
    const out = base.Data ? Buffer.from(base.Data, "base64") : null;
    return { data: out, error: err, raw: body };
  }

  /** The node's chain id (`status` → result.node_info.network). */
  async network(): Promise<string> {
    const body = (await this.call("status", {})) as { result?: { node_info?: { network?: unknown } }; error?: { message?: string } };
    if (body?.error) throw new RpcError(`rpc error: ${body.error.message ?? "unknown"}`, "network");
    const n = body?.result?.node_info?.network;
    if (typeof n !== "string" || !n || n.length > 64) throw new RpcError("malformed status response", "network");
    return n;
  }

  /** Evaluates `<realmPath>.<expr>` and returns the raw qeval text. */
  async qeval(realmPath: string, expr: string): Promise<string> {
    const r = await this.abciQuery("vm/qeval", `${realmPath}.${expr}`);
    if (r.error) throw new RpcError(`qeval failed: ${r.error.split("\n")[0]}`, "query");
    return r.data ? r.data.toString("utf8") : "";
  }
}

/**
 * ugnot balance of an address (abci_query bank/balances/<addr>, which
 * returns a JSON string such as "1020000ugnot"). 0 for an unknown account.
 */
export async function balanceUgnot(rpc: RpcClient, addr: string): Promise<bigint> {
  if (!/^g1[0-9a-z]{38,62}$/.test(addr)) throw new RpcError("bad address", "query");
  const r = await rpc.abciQuery(`bank/balances/${addr}`, "");
  if (r.error) throw new RpcError(`balance query failed: ${r.error}`, "query");
  if (!r.data) return 0n;
  let s: unknown;
  try {
    s = JSON.parse(r.data.toString("utf8"));
  } catch {
    throw new RpcError("malformed balance", "query");
  }
  if (typeof s !== "string") throw new RpcError("malformed balance", "query");
  const m = /(?:^|,)(\d+)ugnot(?:,|$)/.exec(s);
  return m ? BigInt(m[1]!) : 0n;
}
