// Ordered, on-demand rotation for reads from the web proxy, API and signer.
export type RpcRead = "status" | "abci_query" | "tx" | "blockchain" | "block_results";
type Params = Record<string, unknown>;
type Request = (url: string, method: RpcRead, params: Params, timeout: number) => Promise<unknown>;

type Status = { node_info?: { network?: string }; sync_info?: {
  catching_up?: boolean; latest_block_time?: string; latest_block_height?: string;
} };
type Endpoint = {
  url: string;
  retryAt: number;
  checked?: { at: number; height: number; body: unknown };
  probe?: Promise<void>;
};

const HEALTH_MS = 10_000;
const COOLDOWN_MS = 30_000;
const STATUS_TIMEOUT_MS = 1_800;
const READ_TIMEOUT_MS = 3_500;

export class RpcPool {
  private readonly nodes: Endpoint[];
  private high = 0;
  private highAt = 0;

  constructor(urls: string[], private chainId: string, private request: Request) {
    this.nodes = urls.map(url => ({ url, retryAt: 0 }));
  }

  failed(url: string): void {
    const node = this.nodes.find(n => n.url === url);
    if (!node) return;
    node.retryAt = Date.now() + COOLDOWN_MS;
    node.checked = undefined;
  }

  private async check(node: Endpoint, timeout: number): Promise<void> {
    const body = await this.request(node.url, "status", {}, timeout);
    const result = (body as { result?: Status })?.result;
    const sync = result?.sync_info;
    const h = Number(sync?.latest_block_height);
    const age = Date.now() - Date.parse(sync?.latest_block_time ?? "");
    if (result?.node_info?.network !== this.chainId || sync?.catching_up !== false ||
        !Number.isSafeInteger(h) || h <= 0 || !(age >= -30_000 && age <= 60_000)) {
      throw Error("RPC is stale, syncing or on the wrong chain");
    }
    if (node.retryAt > Date.now()) return;
    node.checked = { at: Date.now(), height: h, body };
    if (h > this.high || Date.now() - this.highAt >= 60_000) {
      this.high = h;
      this.highAt = Date.now();
    }
  }

  // Probe lazily in priority order. Concurrent reads share each in-flight status check.
  private async ready(node: Endpoint, until: number, fresh = false): Promise<boolean> {
    const now = Date.now();
    if (node.retryAt > now || until <= now) return false;
    if (fresh || !node.checked || now - node.checked.at >= HEALTH_MS || node.checked.height < this.high) {
      node.probe ??= this.check(node, Math.min(STATUS_TIMEOUT_MS, until - now))
        .catch(() => this.failed(node.url))
        .finally(() => { node.probe = undefined; });
      await node.probe;
    }
    return !!node.checked && node.checked.height >= this.high && Date.now() < until;
  }

  // A caller may choose an endpoint before signing. The pool never accepts a write.
  async select(until = Date.now() + 10_000): Promise<string> {
    for (const node of this.nodes) if (await this.ready(node, until)) return node.url;
    throw Error("No synchronized RPC available");
  }

  async read(method: RpcRead, params: Params, timeout = 10_000): Promise<unknown> {
    if (!["status", "abci_query", "tx", "blockchain", "block_results"].includes(method)) {
      throw Error("Only read methods may be retried");
    }
    const until = Date.now() + timeout;
    let queryFailure: unknown;
    for (const node of this.nodes) {
      // Explicit status reads set the upper bound of the bot's event scan.
      // A probe cached before a claim/cancellation could hide the settlement.
      if (!await this.ready(node, until, method === "status") || !node.checked) continue;
      if (method === "status") return node.checked.body;
      try {
        const body = await this.request(node.url, method, params, Math.min(READ_TIMEOUT_MS, until - Date.now()));
        const reply = body as { result?: {
          response?: { ResponseBase?: { Data?: unknown; Error?: unknown } };
          tx_result?: { ResponseBase?: { Error?: unknown } }; hash?: string; height?: string;
          block_metas?: unknown[]; results?: { deliver_tx?: unknown[] };
        }; error?: unknown };
        // A missing index entry or pruned history is local to one provider.
        // Never retry a deterministic VM error returned inside ResponseBase.
        if (reply?.error) {
          if (method === "abci_query") this.failed(node.url);
          queryFailure = body;
          continue;
        }
        const result = reply?.result;
        if (!result) throw Error("Missing RPC result");
        if (method === "abci_query") {
          const base = result.response?.ResponseBase;
          if (!base || (!base.Error && base.Data !== null && typeof base.Data !== "string")) {
            throw Error("Invalid ABCI response");
          }
        }
        if (method === "tx" && (result.hash !== params.hash || !result.tx_result?.ResponseBase ||
            !("Error" in result.tx_result.ResponseBase) || !Number.isSafeInteger(Number(result.height)) ||
            Number(result.height) < 1)) throw Error("Mismatched receipt");
        if (method === "blockchain" && (!Array.isArray(result.block_metas) ||
            result.block_metas.length !== Number(params.maxHeight) - Number(params.minHeight) + 1)) continue;
        if (method === "block_results" && (result.height !== params.height ||
            !Array.isArray(result.results?.deliver_tx) || !result.results.deliver_tx.length)) continue;
        return body;
      } catch {
        this.failed(node.url);
      }
    }
    if (queryFailure) return queryFailure;
    throw Error("No synchronized RPC available for this read");
  }
}
