// JSON-RPC client for a Gno.land (tm2) node: abci_query and status.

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

  constructor(
    readonly url: string,
    private readonly fetchFn: FetchLike = fetch as unknown as FetchLike,
    private readonly timeoutMs = 10_000,
  ) {}

  /** Raw JSON-RPC call; returns the parsed response body. */
  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(this.url, {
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
