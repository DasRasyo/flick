// Flick server entry point: HTTP API + relayer + keeper + bots in one
// process. Bots start only when their tokens are configured.

import { LocalAttester, LinkMonitor, paused, type Attester } from "./attester.js";
import { LinkCheck } from "./bot/link-check.js";
import { SignerClient } from "./signer-ipc.js";
import { type Announcer, BotCore } from "./bot/core.js";
import { BotStore } from "./bot/store.js";
import { SettlementHistory } from "./chain/history.js";
import { RpcChainEvents } from "./chain/events.js";
import { checkOnlineKey, signingClient } from "./chain/online-key.js";
import { RealmReader } from "./chain/realm.js";
import { watchProviders } from "./chain/rpc-file.js";
import { balanceUgnot, RpcClient } from "./chain/rpc.js";
import { assertBindSecret, loadConfig, PRODUCTION_CHAIN_IDS } from "./config.js";
import { FundsMonitor, isExecutableFile, StartupChecks, withTimeout } from "./health.js";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./http/app.js";
import { Keeper } from "./keeper.js";
import { createLogger, errMsg, tokenSecrets } from "./log.js";
import { Relayer } from "./relayer.js";
import { BindTokens } from "./util/bindtoken.js";

async function main() {
  const cfg = loadConfig();
  const log = createLogger(cfg.logLevel);
  for (const w of cfg.warnings) log.warn(w);
  if (!isExecutableFile(cfg.gnokeyPath)) {
    log.error("gnokey binary not found or not executable at GNOKEY_PATH", { path: cfg.gnokeyPath });
    process.exit(1);
  }
  const rpc = new RpcClient(cfg.rpcUrl);
  const stopProviders = await watchProviders(rpc, cfg.chainId, log);
  const chain = new RealmReader(rpc, cfg.realmPath);
  const tx = signingClient(cfg, rpc, log);
  if (PRODUCTION_CHAIN_IDS.includes(cfg.chainId) || cfg.attesterSocket) {
    await checkOnlineKey(tx, chain, "relayer");
  }
  const botsEnabled = Boolean(cfg.discordToken || cfg.telegramToken);
  if (!cfg.gnokeyPassword) log.warn("GNOKEY_PASSWORD is empty: transactions will fail unless the keybase has no password");

  let tokens: BindTokens | null = null;
  if (cfg.bindSecret) {
    assertBindSecret(cfg);
    tokens = new BindTokens(cfg.bindSecret, cfg.bindTokenTtlSec);
  } else {
    log.warn("BIND_SECRET not set: /api/link and bind links are disabled");
  }

  // Shutdown is wired before anything slow, so SIGTERM always works; it is
  // also the path for fatal findings of the background checks (exit code 1).
  const stops: Array<() => Promise<void> | void> = [stopProviders];
  let app: FastifyInstance | null = null;
  let store: BotStore | null = null;
  let closing = false;
  const shutdown = async (reason: string, code = 0) => {
    if (closing) return;
    closing = true;
    log.info("shutting down", { reason });
    // Stay well inside Docker's stop timeout (run with --stop-timeout 60).
    const force = setTimeout(() => {
      log.error("shutdown took longer than 50 s: exiting");
      process.exit(code || 1);
    }, 50_000);
    force.unref();
    if (app) await app.close().catch(() => undefined);
    for (const s of stops.reverse()) await Promise.resolve(s()).catch(() => undefined);
    store?.close();
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  const fatal = (msg: string, fields: Record<string, unknown>) => {
    log.error(msg, fields);
    void shutdown("fatal", 1);
  };

  store = new BotStore(cfg.dbPath);
  const db = store;
  const events = new RpcChainEvents(rpc, cfg.realmPath);
  const service: Attester = !cfg.linkingConfigured
    ? { status: async () => ({ address: null, balance: null, state: "not_configured" }), bind: async () => { throw paused(); } }
    : cfg.attesterSocket
      ? new SignerClient(cfg.attesterSocket, cfg.chainId + "/" + cfg.realmPath)
      : new LocalAttester(db.db, cfg, tx, a => balanceUgnot(rpc, a));
  const keySource = {
    address: async (role: "attester" | "relayer") => role === "attester" && tokens
      ? (await service.status()).address : tx.address(role),
  };
  let monitor: LinkMonitor | undefined;
  const linkCheck = tokens ? new LinkCheck(db.db, cfg, Date.now, () => monitor?.trafficNotice()) : null;
  const core = new BotCore(
    db,
    chain,
    tx,
    tokens,
    {
      linkGuard: linkCheck ? {
        service, check: linkCheck, turnstile: !!cfg.turnstile, configured: cfg.linkingConfigured,
        refresh: () => { void monitor?.poll(); },
      } : undefined,
      chainId: cfg.chainId,
      webUrl: cfg.webUrl,
      intentTtlSec: cfg.intentTtlSec,
      bindTokenTtlSec: cfg.bindTokenTtlSec,
      gnowebUrl: cfg.gnowebUrl,
      realmPath: cfg.realmPath,
      discordInviteUrl: cfg.discordInviteUrl,
      telegramBotUrl: cfg.telegramBotUrl,
      events,
    },
    log.child({ mod: "bot" }),
  );
  const relayer = new Relayer(chain, tx, cfg.chainId, cfg.realmPath, { log: log.child({ mod: "relayer" }) });
  if (linkCheck) {
    monitor = new LinkMonitor(db.db, service, log, message => core.privateNotice(cfg.bindAlertTo, message), cfg.chainId);
    void monitor.poll();
    const timer = setInterval(() => {
      try { linkCheck.prune(); } catch { log.warn("link activity cleanup failed"); }
      void monitor?.poll();
    }, 30_000);
    stops.push(() => clearInterval(timer));
  }
  const funds = new FundsMonitor(keySource, (a) => balanceUgnot(rpc, a), cfg.minGasBalanceUgnot, 10_000, Date.now, tokens !== null);
  const history = new SettlementHistory(db.db, events, () => rpc.network(), cfg.chainId, cfg.realmPath, cfg.historyFrom);
  stops.push(history.start(() => log.warn("Flick history paused, retrying")));
  app = await buildApp({
    history,
    chainId: cfg.chainId,
    realmPath: cfg.realmPath,
    webOrigin: cfg.webOrigin,
    trustProxyHops: cfg.trustProxyHops,
    rpcProxyEnabled: cfg.rpcProxyEnabled,
    chain,
    tx,
    rpc,
    relayer,
    core,
    funds,
    linkMonitor: monitor,
    turnstile: cfg.turnstile,
    dbWritable: () => db.writable(),
    log: log.child({ mod: "http" }),
  });

  core.start(cfg.intentPollMs);
  stops.push(() => core.stop());

  const keeper = new Keeper(chain, tx, log.child({ mod: "keeper" }), {
    funds,
    events,
    onDelivered: (handle, ugnot) => void core.notifyReceived(handle, ugnot),
  });
  if (cfg.keeperEnabled && cfg.keeperIntervalMs > 0) {
    keeper.start(cfg.keeperIntervalMs);
    stops.push(() => keeper.stop());
  }

  // Isolation is checked at startup. Adapter login and signing probes run in the background.
  await app.listen({ port: cfg.port, host: cfg.host });
  log.info("flick server listening", {
    port: cfg.port,
    chainId: cfg.chainId,
    realm: cfg.realmPath,
    discord: Boolean(cfg.discordToken),
    telegram: Boolean(cfg.telegramToken),
  });

  // A wrong CHAIN_ID passes every dry run and then fails every broadcast; a
  // wrong GNOKEY_PASSWORD only shows as every claim failing with 503. Both are
  // checked in the background (see StartupChecks): fatal findings shut the
  // server down (exit 1), inconclusive ones are retried every 30 s.
  const checks = new StartupChecks({
    tx,
    rpc,
    chainId: cfg.chainId,
    // The attester key is only used by the bots (Bind).
    roles: botsEnabled && !cfg.attesterSocket && cfg.linkingConfigured ? ["relayer", "attester"] : ["relayer"],
    production: PRODUCTION_CHAIN_IDS.includes(cfg.chainId),
    keyName: (role) => (role === "relayer" ? cfg.relayerKey : cfg.attesterKey),
    log,
  });
  // Bots log in only after the first check round found nothing fatal: a
  // misconfigured container that exits and restarts in a loop must not log the
  // Discord bot in each time (Discord resets a token after 1,000 logins a day).
  let firstRoundOk!: () => void;
  const firstRound = new Promise<void>((resolve) => (firstRoundOk = resolve));
  void (async () => {
    while (!closing) {
      const r = await checks.run().catch((e): { done: false } => {
        log.warn("startup check failed, retrying in 30 s", { err: errMsg(e) });
        return { done: false };
      });
      if (closing) return;
      if ("fatal" in r) return fatal(r.fatal, r.fields);
      firstRoundOk();
      if (r.done) return log.info("startup checks passed (chain id, keys, signing)");
      await sleep(30_000);
    }
  })();

  // Sanity checks that help operators; never fatal (the chain may be down).
  void (async () => {
    const lookup = (role: "relayer" | "attester") =>
      keySource.address(role).catch((e) => {
        log.warn("key lookup failed", { role, err: errMsg(e) });
        return undefined;
      });
    try {
      const c = await chain.config({ fresh: true });
      if (c.pkgPath !== cfg.realmPath) log.warn("realm reports a different pkgPath", { pkgPath: c.pkgPath });
      if (botsEnabled) {
        const att = await lookup("attester");
        if (att === null) log.warn("attester key not found in keybase", { key: cfg.attesterKey });
        else if (att && !(await chain.isAttester(att))) log.warn("attester key is not registered in the realm (AddAttester)");
      }
      if ((await lookup("relayer")) === null) log.warn("relayer key not found in keybase", { key: cfg.relayerKey });
      // The realm's own address (refused as a claim recipient) must hold the open envelopes.
      const open = await chain.openEnvelopes(0, 50);
      const held = await balanceUgnot(rpc, relayer.realmAddr);
      const owed = open.reduce((n, e) => n + BigInt(e.amount) + BigInt(e.fee), 0n);
      if (held < owed) log.warn("derived realm address does not hold the open envelopes", { realmAddr: relayer.realmAddr });
      if (await tx.gasPriceTooHigh()) log.warn("chain gas price is above MAX_GAS_PRICE_UGNOT_PER_1000: transactions are refused");
      const f = await funds.funds({ fresh: true });
      for (const role of f.low) log.warn("gas balance low: fund this key", { role, min: f.minGasBalance });
    } catch (e) {
      log.warn("startup chain check failed", { err: errMsg(e) });
    }
  })();

  // Bots start in the background: an unreachable Telegram or Discord must not
  // block or kill the relayer. Failures are logged and retried with backoff.
  const startBot = (label: "discord" | "telegram", token: string, start: () => Promise<{ announcer: Announcer; stop(): Promise<void> }>) => {
    let attempt = 0;
    
    const tryStart = async () => {
      if (closing) return;
      const p = start();
      try {
        const bot = await withTimeout(p, BOT_START_TIMEOUT_MS, `${label} start timed out`);
        if (closing) return void (await bot.stop().catch(() => undefined));
        // A failed or late login must never consume pending announcements.
        const unregister = core.registerAnnouncer(label, bot.announcer);
        stops.push(() => {
          unregister();
          return bot.stop();
        });
        if (attempt > 0) log.info(`${label} started`, { attempts: attempt + 1 });
      } catch (e) {
        // Timed out: if it still comes up later, stop it (a retry follows).
        void p.then((late) => late.stop(), () => undefined).catch(() => undefined);
        const delayMs = Math.min(15_000 * 2 ** attempt, 300_000);
        attempt++;
        log.error(`${label} start failed`, { err: errMsg(e, tokenSecrets(token)), attempt, retryInSec: delayMs / 1000 });
        setTimeout(() => void tryStart(), delayMs).unref();
      }
    };
    void firstRound.then(() => tryStart());
  };
  if (cfg.discordToken) {
    const { startDiscord } = await import("./discord/index.js");
    startBot("discord", cfg.discordToken, () => startDiscord(core, cfg.discordToken, log.child({ mod: "discord" })));
  }
  if (cfg.telegramToken) {
    const { startTelegram } = await import("./telegram/index.js");
    startBot("telegram", cfg.telegramToken, () => startTelegram(core, cfg.telegramToken, log.child({ mod: "telegram" })));
  }
}

/** Upper bound for one bot start attempt (grammY calls time out after 30 s each). */
const BOT_START_TIMEOUT_MS = 120_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms).unref());
}

main().catch((e) => {
  process.stderr.write(`fatal: ${errMsg(e)}\n`);
  process.exit(1);
});
