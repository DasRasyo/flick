import type { Config } from "../config.js";
import type { Logger } from "../log.js";
import { GnokeyClient } from "./gnokey.js";
import type { RpcClient } from "./rpc.js";
import type { ChainReader, Role } from "./types.js";

export function signingClient(cfg: Config, rpc: RpcClient, log: Logger) {
  return new GnokeyClient(
    {
      gnokeyPath: cfg.gnokeyPath,
      home: cfg.gnokeyHome,
      password: cfg.gnokeyPassword,
      chainId: cfg.chainId,
      remote: cfg.rpcUrl,
      realmPath: cfg.realmPath,
      keys: { relayer: cfg.relayerKey, attester: cfg.attesterKey },
      gasPrice: cfg.gasPrice,
      gasMultiplier: cfg.gasMultiplier,
      simulateGasCap: cfg.simulateGasCap,
      timeoutMs: cfg.txTimeoutMs,
      maxGasPrice: cfg.maxGasPrice,
    },
    rpc,
    undefined,
    log.child({ mod: "tx" }),
  );
}

export async function checkOnlineKey(client: Pick<GnokeyClient, "isolatedAddress">, chain: ChainReader, role: Role) {
  const address = await client.isolatedAddress(role);
  const cfg = await chain.config({ fresh: true });
  if (!cfg.admin || address === cfg.admin || address === cfg.pendingAdmin) {
    throw new Error("The administrator must stay offline and separate from the online roles");
  }
  if (role === "relayer" && await chain.isAttester(address)) {
    throw new Error("Use a relayer key without attester privileges");
  }
  return address;
}
