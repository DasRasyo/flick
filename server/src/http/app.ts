// HTTP API (Fastify). See docs/api.md "Server HTTP API".

import type { LinkMonitor } from "../attester.js";
import { registerWidget, type TurnstileConfig } from "./turnstile.js";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import type { BotCore } from "../bot/core.js";
import type { RpcClient } from "../chain/rpc.js";
import type { SettlementHistory } from "../chain/history.js";
import { isEnvelopeId } from "../util/validate.js";
import { estimate } from "../chain/preview.js";
import { RpcError } from "../chain/rpc.js";
import type { ChainReader, TxSender } from "../chain/types.js";
import { ApiError } from "../errors.js";
import type { Logger } from "../log.js";
import { errMsg, silentLogger } from "../log.js";
import type { FundsMonitor } from "../health.js";
import { parseClaimBody, type Relayer } from "../relayer.js";

export interface AppDeps {
  chainId: string;
  realmPath: string;
  webOrigin: string;
  /** Reverse-proxy hops to trust for the client IP (0 = none). */
  trustProxyHops: number;
  rpcProxyEnabled: boolean;
  chain: ChainReader;
  tx: TxSender;
  rpc: RpcClient;
  history?: Pick<SettlementHistory, "get">;
  relayer: Relayer;
  core: BotCore;
  funds?: FundsMonitor;
  turnstile?: TurnstileConfig;
  linkMonitor?: LinkMonitor;
  /** Whether the SQLite database accepts writes (health; checked at most every 10 s). */
  dbWritable?: () => boolean;
  log?: Logger;
  /** Clock for the health probe cache (tests). */
  now?: () => number;
  /** Requests per minute per IP. */
  limits?: Partial<Record<"claim" | "link" | "intent" | "rpc" | "health", number>>;
}

const MAX_RPC_DATA = 2048;

/** Checks a proxied abci_query: only realm reads of the configured realm, and auth/gasprice. */
export function checkProxyQuery(realmPath: string, path: unknown, data: unknown): string {
  // The chain's minimum gas price (read by the web before signing). No data.
  if (path === "auth/gasprice") {
    if (data !== "" && data !== undefined && data !== null) throw new ApiError(400, "bad_data", "auth/gasprice takes no data.");
    return "";
  }
  if (path !== "vm/qeval" && path !== "vm/qrender") throw new ApiError(400, "bad_path", "Only vm/qeval and vm/qrender are allowed.");
  if (typeof data !== "string" || data.length === 0 || data.length > MAX_RPC_DATA || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new ApiError(400, "bad_data", "data must be base64.");
  }
  const decoded = Buffer.from(data, "base64").toString("utf8");
  const sep = path === "vm/qeval" ? "." : ":";
  if (!decoded.startsWith(realmPath + sep)) throw new ApiError(403, "bad_realm", "Only the Flick realm can be queried.");
  if (/[\u0000-\u001f]/.test(decoded)) throw new ApiError(400, "bad_data", "Control characters are not allowed.");
  return data;
}

/**
 * Fastify trustProxy for N hops (proxy-addr semantics of a number: trust the
 * N nearest proxies, take the next address as the client IP). 0 = trust none.
 */
export function trustHops(n: number): false | ((addr: string, hop: number) => boolean) {
  return n > 0 ? (_addr: string, hop: number) => hop < n : false;
}

export async function buildApp(d: AppDeps): Promise<FastifyInstance> {
  const log = d.log ?? silentLogger;
  const app = Fastify({ logger: false, trustProxy: trustHops(d.trustProxyHops), bodyLimit: 8 * 1024 });
  const lim = { claim: 10, link: 10, intent: 60, rpc: 120, health: 60, ...d.limits };

  await app.register(helmet, {
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: "cross-origin" },
  });
  await app.register(cors, { origin: [d.webOrigin], methods: ["GET", "POST"], maxAge: 600 });
  await app.register(rateLimit, { global: false });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.status(err.status).send({ error: err.message, code: err.code, ...(err.reason ? { reason: err.reason } : {}) });
    }
    if (err instanceof RpcError) {
      return reply.status(503).send({ error: "The chain is not reachable right now. Please try again.", code: "chain_unavailable" });
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode === 429) return reply.status(429).send({ error: "Too many requests. Slow down a little.", code: "rate_limited" });
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: "Bad request.", code: "bad_request" });
    }
    log.error("unhandled request error", { route: req.routeOptions.url, err: errMsg(err) });
    return reply.status(500).send({ error: "Internal error.", code: "internal" });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: "Not found.", code: "not_found" }));

  const rl = (max: number) => ({ rateLimit: { max, timeWindow: 60_000 } });

  app.get<{ Params: { id: string } }>("/api/settlement/:id", { config: rl(lim.rpc) }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { id } = req.params;
    if (!isEnvelopeId(id)) throw new ApiError(400, "bad_id", "Invalid envelope.");
    return { chainId: d.chainId, realm: d.realmPath, id, settlement: d.history?.get(id) ?? null };
  });

  let previews = 0;
  app.post("/api/estimate", { config: rl(30), bodyLimit: 2048 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (previews >= 4) throw new ApiError(503, "preview_busy", "Retry shortly.");
    previews++;
    try {
      return await estimate(d.rpc, d.chainId, d.realmPath, req.body);
    } finally { previews--; }
  });

  app.post("/relay/claim", { config: rl(lim.claim) }, async (req) => {
    return d.relayer.claim(parseClaimBody(req.body));
  });

  app.get<{ Params: { id: string } }>("/api/intent/:id", { config: rl(lim.intent) }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return d.core.intentView(req.params.id);
  });

  app.post<{ Params: { id: string } }>("/api/intent/:id/sender", { config: rl(lim.link) }, async (req) => {
    return d.core.setSender(req.params.id, req.body);
  });

  if (d.turnstile) registerWidget(app, d.turnstile, d.webOrigin);
  app.post("/api/link", { config: rl(lim.link) }, async (req) => {
    return d.core.link(req.body, req.ip);
  });

  // Chain reachability is probed at most every 10 s, not on every request.
  let chainProbe: { at: number; ok: Promise<boolean> } | null = null;
  const healthNow = d.now ?? Date.now;
  const chainReachable = (): Promise<boolean> => {
    const t = healthNow();
    if (!chainProbe || t - chainProbe.at >= 10_000) {
      chainProbe = {
        at: t,
        ok: d.chain.config({ fresh: true }).then(
          () => true,
          () => false,
        ),
      };
    }
    return chainProbe.ok;
  };
  let dbProbe: { at: number; ok: boolean } | null = null;
  const dbOk = (): boolean | undefined => {
    if (!d.dbWritable) return undefined;
    const t = healthNow();
    if (!dbProbe || t - dbProbe.at >= 10_000) dbProbe = { at: t, ok: d.dbWritable() };
    return dbProbe.ok;
  };
  const gasPriceHigh = async (): Promise<boolean> => {
    try {
      return (await d.tx.gasPriceTooHigh?.()) ?? false;
    } catch {
      return false;
    }
  };

  // Uptime monitors give up after a few seconds: a hanging RPC must turn into a
  // quick 503, not a request that never answers.
  const within = <T>(p: Promise<T>, fallback: T, ms = 4_000): Promise<T> =>
    new Promise<T>((resolve) => {
      const timer = setTimeout(() => resolve(fallback), ms);
      timer.unref?.();
      p.then(
        (v) => { clearTimeout(timer); resolve(v); },
        () => { clearTimeout(timer); resolve(fallback); },
      );
    });

  app.get("/api/health", { config: rl(lim.health) }, async (_req, reply) => {
    const [chainOk, priceHigh] = await Promise.all([within(chainReachable(), false), within(gasPriceHigh(), false)]);
    reply.header("cache-control", "no-store");
    const db = dbOk();
    const linking = d.linkMonitor?.state;
    const dbFields = db === undefined ? {} : { db };
    if (!d.funds) {
      const [relayer, attester] = await Promise.all([
        within(d.tx.address("relayer").catch(() => null), null),
        within(d.tx.address("attester").catch(() => null), null),
      ]);
      const ok = chainOk && !priceHigh && db !== false;
      if (!ok) reply.status(503);
      return { ok, chainId: d.chainId, realm: d.realmPath, chain: chainOk, ...dbFields, relayer, attester, gasPriceHigh: priceHigh };
    }
    const f = await within(d.funds.funds(), null);
    if (!f) {
      reply.status(503);
      return { ok: false, chainId: d.chainId, realm: d.realmPath, chain: chainOk, ...dbFields, gasPriceHigh: priceHigh, balanceUnknown: ["relayer", "attester"] };
    }
    const ok = (!linking || linking === "ready") && chainOk && f.low.length === 0 && f.unknown.length === 0 && !priceHigh && db !== false;
    if (!ok) reply.status(503);
    return {
      ok,
      chainId: d.chainId,
      realm: d.realmPath,
      chain: chainOk,
      ...dbFields,
      relayer: f.relayer,
      attester: f.attester,
      relayerBalance: f.relayerBalance,
      attesterBalance: f.attesterBalance,
      linking,
      minGasBalance: f.minGasBalance,
      lowGas: f.low,
      balanceUnknown: f.unknown,
      gasPriceHigh: priceHigh,
    };
  });

  if (d.rpcProxyEnabled) {
    const forward = async (id: unknown, path: unknown, data: unknown) => {
      const ok = checkProxyQuery(d.realmPath, path, data);
      const body = (await d.rpc.call("abci_query", { path, data: ok })) as Record<string, unknown>;
      return { ...body, id: typeof id === "number" || typeof id === "string" ? id : null };
    };
    app.post("/api/rpc", { config: rl(lim.rpc) }, async (req) => {
      const b = req.body as { id?: unknown; method?: unknown; params?: { path?: unknown; data?: unknown; hash?: unknown } } | null;
      if (!b?.params || typeof b.params !== "object" || (b.method !== "abci_query" && b.method !== "tx")) {
        throw new ApiError(400, "bad_method", "Only read queries and receipt lookups are allowed.");
      }
      if (b.method === "abci_query") return forward(b.id, b.params.path, b.params.data);
      const hash = b.params.hash;
      if (typeof hash !== "string" || Object.keys(b.params).length !== 1 ||
          !/^[A-Za-z0-9+/]{43}=$/.test(hash) || Buffer.from(hash, "base64").toString("base64") !== hash) {
        throw new ApiError(400, "bad_data", "Expected a 32-byte transaction hash in base64.");
      }
      const { height, base } = await d.rpc.receipt(hash);
      const events = Array.isArray(base.Events) ? base.Events.filter(e => e?.pkg_path === d.realmPath) : [];
      if (!events.length || base.Error !== null) throw new ApiError(404, "no_receipt", "No confirmed Flick receipt.");
      // Never return the raw transaction or events of other realms.
      return {
        jsonrpc: "2.0", id: typeof b.id === "number" || typeof b.id === "string" ? b.id : null,
        result: { hash, height: String(height), tx_result: { ResponseBase: { Error: null, Events: events, Data: null } } },
      };
    });
    app.get<{ Querystring: { path?: string; data?: string } }>("/api/rpc", { config: rl(lim.rpc) }, async (req) => {
      return forward(1, req.query.path, req.query.data);
    });
  }

  return app;
}
