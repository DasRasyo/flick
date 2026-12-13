import Database from "better-sqlite3";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { LocalAttester } from "./attester.js";
import { checkOnlineKey, signingClient } from "./chain/online-key.js";
import { RealmReader } from "./chain/realm.js";
import { watchProviders } from "./chain/rpc-file.js";
import { balanceUgnot, RpcClient } from "./chain/rpc.js";
import { loadConfig } from "./config.js";
import { StartupChecks } from "./health.js";
import { createLogger } from "./log.js";
import { signerApp } from "./signer-ipc.js";

async function start() {
  process.umask(0o077);
  const cfg = loadConfig(process.env, "signer");
  const log = createLogger(cfg.logLevel);
  const rpc = new RpcClient(cfg.rpcUrl);
  const stopProviders = await watchProviders(rpc, cfg.chainId, log);
  const chain = new RealmReader(rpc, cfg.realmPath);
  const tx = signingClient(cfg, rpc, log);
  const address = await checkOnlineKey(tx, chain, "attester");
  const checks = new StartupChecks({
    tx, rpc, chainId: cfg.chainId, roles: ["attester"], production: true, keyName: () => cfg.attesterKey, log,
  });
  const check = await checks.run();
  if ("fatal" in check || !check.done || !await chain.isAttester(address)) {
    throw new Error("Signer startup checks failed. Check chain, attester registration, key and funding.");
  }
  mkdirSync(dirname(cfg.dbPath), { recursive: true });
  const db = new Database(cfg.dbPath);
  const service = new LocalAttester(db, cfg, tx, a => balanceUgnot(rpc, a));
  const app = signerApp(service, cfg.chainId + "/" + cfg.realmPath);
  await app.listen({ path: cfg.attesterSocket });
  chmodSync(cfg.attesterSocket, 0o600);
  await service.status();
  const timer = setInterval(() => void service.status(), 30_000);
  const stop = async () => {
    clearInterval(timer);
    stopProviders();
    await app.close();
    db.close();
  };
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  log.info("Attester ready on private socket");
}

start().catch(() => {
  console.error("Signer unavailable. Check the dedicated keybase, chain, socket, database and Turnstile settings.");
  process.exit(1);
});
