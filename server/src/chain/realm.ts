// Typed read access to the Flick realm through vm/qeval.

import { gnoIntArg, gnoStringArg, parseQevalResult, qevalJSON, qevalString } from "./qeval.js";
import type { RpcClient } from "./rpc.js";
import type { Binding, ChainIntent, ChainReader, Envelope, Pending, RealmConfig, RealmStats } from "./types.js";

export class RealmReader implements ChainReader {
  private cfgCache: { at: number; value: RealmConfig } | null = null;

  constructor(
    private readonly rpc: RpcClient,
    readonly realmPath: string,
    private readonly configTtlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  private q(expr: string): Promise<string> {
    return this.rpc.qeval(this.realmPath, expr);
  }

  async envelopeOf(id: number): Promise<Envelope | null> {
    return qevalJSON<Envelope>(await this.q(`EnvelopeOf(${gnoIntArg(id)})`));
  }

  async addressOf(handle: string): Promise<string | null> {
    const s = qevalString(await this.q(`AddressOf(${gnoStringArg(handle)})`));
    return s === "" ? null : s;
  }

  async pendingOf(handle: string): Promise<Pending> {
    // An empty queue is an explicit object. Missing or inconsistent data
    // cannot confirm that there is nothing left to deliver.
    const p = qevalJSON<Pending>(await this.q(`PendingOf(${gnoStringArg(handle)})`));
    if (!p || !Array.isArray(p.ids) || p.count !== p.ids.length ||
        !Number.isSafeInteger(p.total) || p.total < 0 || (p.total === 0) !== (p.count === 0) ||
        p.ids.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(p.ids).size !== p.count) {
      throw new Error("invalid PendingOf response");
    }
    return p;
  }

  async intentStatus(sender: string, intentId: string): Promise<ChainIntent | null> {
    return qevalJSON<ChainIntent>(await this.q(`IntentStatus(${gnoStringArg(sender)}, ${gnoStringArg(intentId)})`));
  }

  async bindingOf(handle: string): Promise<Binding | null> {
    return qevalJSON<Binding>(await this.q(`BindingOf(${gnoStringArg(handle)})`));
  }

  async config(opts?: { fresh?: boolean }): Promise<RealmConfig> {
    const t = this.now();
    if (!opts?.fresh && this.cfgCache && t - this.cfgCache.at < this.configTtlMs) return this.cfgCache.value;
    const v = qevalJSON<RealmConfig>(await this.q("Config()"));
    if (!v) throw new Error("realm returned empty Config()");
    this.cfgCache = { at: t, value: v };
    return v;
  }

  async openEnvelopes(afterId: number, max: number): Promise<Envelope[]> {
    return qevalJSON<Envelope[]>(await this.q(`OpenEnvelopes(${gnoIntArg(afterId)}, ${gnoIntArg(max)})`)) ?? [];
  }

  async stats(): Promise<RealmStats> {
    const v = qevalJSON<RealmStats>(await this.q("Stats()"));
    if (!v) throw new Error("realm returned empty Stats()");
    return v;
  }

  async isAttester(addr: string): Promise<boolean> {
    const v = parseQevalResult(await this.q(`IsAttester(${gnoStringArg(addr)})`));
    return v.type === "bool" && v.value === true;
  }
}
