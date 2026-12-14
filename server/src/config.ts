// Configuration from environment variables. Everything chain-specific is
// config, never hard-coded in logic. See .env.example for documentation.

import type { TurnstileConfig } from "./http/turnstile.js";
import os from "node:os";
import path from "node:path";

export interface Config {
  port: number;
  host: string;
  /** Number of reverse-proxy hops to trust for X-Forwarded-For (Fastify trustProxy). */
  trustProxyHops: number;
  webUrl: string; // public web app base URL, no trailing slash
  webOrigin: string; // CORS origin allowed to call the API
  rpcUrl: string;
  chainId: string;
  realmPath: string;
  /** gnoweb base URL for on-chain proof links ("" = no links). */
  gnowebUrl: string;
  gnokeyPath: string;
  gnokeyHome: string;
  gnokeyPassword: string;
  relayerKey: string;
  attesterKey: string;
  /** Minimum gas price as a fraction: amount ugnot per `gas` units. */
  gasPrice: { amount: bigint; gas: bigint };
  /** Highest gas price paid (MAX_GAS_PRICE_UGNOT_PER_1000 ugnot per 1000 gas); above it nothing is broadcast. */
  maxGasPrice: { amount: bigint; gas: bigint };
  gasMultiplier: number; // gas-wanted = simulated gas × this (default 1.15; capped by the relay fee, see chain/gnokey.ts planGas)
  simulateGasCap: number; // gas-wanted used for the dry run
  txTimeoutMs: number;
  dbPath: string;
  bindSecret: string;
  turnstile?: TurnstileConfig;
  bindAlertTo: string;
  attesterSocket: string;
  bindReserve: number;
  bindDropLimit: number;
  bindIpAccounts: number;
  bindWalletAccounts: number;
  linkingConfigured: boolean;
  bindTokenTtlSec: number;
  intentTtlSec: number;
  intentPollMs: number;
  historyFrom?: number;
  keeperIntervalMs: number; // 0 disables the keeper
  keeperEnabled: boolean;
  rpcProxyEnabled: boolean;
  discordToken: string;
  discordAppId: string;
  discordGuildId: string;
  telegramToken: string;
  /** Invite link shown in /help on Discord ("" = none). */
  discordInviteUrl: string;
  /** Bot link shown in /help on Telegram ("" = t.me/<bot>?startgroup). */
  telegramBotUrl: string;
  /** /api/health reports ok:false (503) below this relayer/attester balance. */
  minGasBalanceUgnot: bigint;
  /** Non-fatal configuration warnings for the operator log. */
  warnings: string[];
  logLevel: "debug" | "info" | "warn" | "error";
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string, def?: string): string {
  const v = env[key];
  if (v === undefined || v === "") {
    if (def === undefined) throw new ConfigError(`missing required env ${key}`);
    return def;
  }
  return v.trim();
}

function int(env: Env, key: string, def: number, min = 0): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  if (!/^\d+$/.test(raw.trim())) throw new ConfigError(`${key} must be a non-negative integer`);
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min) throw new ConfigError(`${key} must be >= ${min}`);
  return n;
}

function bool(env: Env, key: string, def: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  throw new ConfigError(`${key} must be true or false`);
}

/**
 * Parses a gas price such as "0.001" (ugnot per gas) or "1ugnot/1000gas"
 * (the chain's own notation) into an exact fraction.
 */
export function parseGasPrice(raw: string): { amount: bigint; gas: bigint } {
  const s = raw.trim();
  const frac = /^(\d+)ugnot\/(\d+)gas$/.exec(s);
  if (frac) {
    const amount = BigInt(frac[1]!);
    const gas = BigInt(frac[2]!);
    if (gas === 0n) throw new ConfigError("gas price denominator must be > 0");
    return { amount, gas };
  }
  const dec = /^(\d+)(?:\.(\d{1,18}))?$/.exec(s);
  if (dec) {
    const decimals = dec[2] ?? "";
    const gas = 10n ** BigInt(decimals.length);
    const amount = BigInt(dec[1]! + decimals);
    return { amount, gas };
  }
  throw new ConfigError(`bad gas price "${raw}": use e.g. 0.001 or 1ugnot/1000gas`);
}

/** Default gnoweb per known chain id (docs/api.md "Chains"). */
export const DEFAULT_GNOWEB: Record<string, string> = {
  dev: "http://127.0.0.1:8888",
  "onyx-1": "https://onyx.testnets.gno.land",
  "gnoland-1": "https://gno.land",
};

/**
 * An optional http(s) URL without trailing slashes. `base` URLs (WEB_URL,
 * RPC_URL: other URLs are built from them or they are fetched) must not carry
 * credentials, a query or a fragment, and come back normalized as
 * origin + path (so `HTTPS://Host/app/` and `http:/host` are read the way the
 * URL parser reads them, never kept verbatim).
 */
function optUrl(env: Env, key: string, def = "", base = false): string {
  const v = (env[key] ?? "").trim() || def;
  if (!v) return "";
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(`${key} must be an absolute URL`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ConfigError(`${key} must be http(s)`);
  if (!base) return v.replace(/\/+$/, "");
  if (u.username || u.password) throw new ConfigError(`${key} must not contain a user name or password`);
  if (/[?#]/.test(v)) throw new ConfigError(`${key} must not contain a query (?) or fragment (#)`);
  return (u.origin + u.pathname).replace(/\/+$/, "");
}

/** Chain ids of public networks: a misconfiguration there loses real money or users. */
export const PRODUCTION_CHAIN_IDS = ["onyx-1", "gnoland-1"];

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1"]);

/** Loopback, unspecified or private-network host names and IP literals (trailing dots ignored). */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, "");
  if (LOCAL_HOSTS.has(h) || h.endsWith(".localhost")) return true;
  if (h.startsWith("[")) {
    const v6 = h.slice(1, -1);
    return v6 === "::" || v6 === "::1" || v6.startsWith("::ffff:") || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/**
 * Refuses settings that only make sense on a local dev chain when CHAIN_ID
 * names a public network (onyx-1, gnoland-1).
 */
function assertProduction(env: Env, chainId: string, webUrl: string): void {
  if (!PRODUCTION_CHAIN_IDS.includes(chainId)) return;
  const u = new URL(webUrl);
  if (u.protocol !== "https:") throw new ConfigError(`WEB_URL must be https on ${chainId}`);
  if (u.username || u.password) throw new ConfigError(`WEB_URL must not contain a user name or password on ${chainId}`);
  if (isLocalOrPrivateHost(u.hostname)) {
    throw new ConfigError(`WEB_URL must be the public web app URL on ${chainId}, not localhost or a private address`);
  }
  if (!(env.RPC_URL ?? "").trim()) throw new ConfigError(`RPC_URL must be set explicitly on ${chainId}`);
  if (!(env.GNOKEY_PASSWORD ?? "").trim()) throw new ConfigError(`GNOKEY_PASSWORD must not be empty on ${chainId}`);
  // Bind tokens exist only for the chat bots: a relay-only operator needs no BIND_SECRET.
  const botsOn = Boolean((env.DISCORD_TOKEN ?? "").trim() || (env.TELEGRAM_TOKEN ?? "").trim());
  if (botsOn && !env.BIND_SECRET) throw new ConfigError(`BIND_SECRET must be set on ${chainId} when a bot is enabled (e.g. \`openssl rand -hex 32\`)`);
}

const REALM_PATH_RE = /^gno\.land\/r\/[a-z0-9_]+(\/[a-z0-9_]+)*$/;

export function loadConfig(env: Env = process.env, role: "api" | "signer" = "api"): Config {
  const webUrl = optUrl(env, "WEB_URL", "http://127.0.0.1:5173", true);
  const webOrigin = str(env, "WEB_ORIGIN", new URL(webUrl).origin);
  const rpcUrl = optUrl(env, "RPC_URL", "http://127.0.0.1:26657", true);
  const realmPath = str(env, "REALM_PATH", "gno.land/r/test/flick");
  if (!REALM_PATH_RE.test(realmPath)) throw new ConfigError("REALM_PATH looks invalid");
  const chainId = str(env, "CHAIN_ID", "dev");
  if (!/^[a-zA-Z0-9_.-]{1,50}$/.test(chainId)) throw new ConfigError("CHAIN_ID looks invalid");
  assertProduction(env, chainId, webUrl);
  if (PRODUCTION_CHAIN_IDS.includes(chainId) && realmPath === "gno.land/r/test/flick") {
    throw new ConfigError(`REALM_PATH must name the deployed realm on ${chainId}`);
  }
  const gasMultiplier = Number(str(env, "GAS_MULTIPLIER", "1.15"));
  if (!(gasMultiplier >= 1.05 && gasMultiplier <= 5)) throw new ConfigError("GAS_MULTIPLIER must be in [1.05, 5]");
  const bindSecret = env.BIND_SECRET ?? "";
  const logLevel = str(env, "LOG_LEVEL", "info");
  const warnings: string[] = [];
  const attesterSocket = str(env, "ATTESTER_SOCKET", "");
  if (attesterSocket && (!path.isAbsolute(attesterSocket) || Buffer.byteLength(attesterSocket) > 100)) {
    throw new ConfigError("ATTESTER_SOCKET must be an absolute path of at most 100 bytes");
  }
  if (role === "signer" && (!attesterSocket || bindSecret || env.DISCORD_TOKEN || env.TELEGRAM_TOKEN)) {
    throw new ConfigError("The signer needs its own environment with ATTESTER_SOCKET and no bot credentials");
  }
  const siteKey = str(env, "TURNSTILE_SITE_KEY", "");
  const secret = str(env, "TURNSTILE_SECRET_KEY", "");
  const origin = optUrl(env, "TURNSTILE_ORIGIN", "", true);
  const production = PRODUCTION_CHAIN_IDS.includes(chainId);
  let turnstile: TurnstileConfig | undefined;
  const isolatedApi = role === "api" && (production || !!attesterSocket);
  if (isolatedApi && secret) throw new ConfigError("Set TURNSTILE_SECRET_KEY on the signer only");
  if (siteKey || secret || origin) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(siteKey) || (!isolatedApi && !secret) || !origin) {
      throw new ConfigError("Check TURNSTILE_SITE_KEY and TURNSTILE_ORIGIN, plus TURNSTILE_SECRET_KEY on the signer");
    }
    if (new URL(origin).origin !== origin || origin === webOrigin || origin === new URL(webUrl).origin
        || webOrigin !== new URL(webUrl).origin || (production && !origin.startsWith("https://"))) {
      throw new ConfigError("TURNSTILE_ORIGIN must be a separate API origin and WEB_ORIGIN must match WEB_URL");
    }
    if (production && [siteKey, secret].some(k => /^[1-5]x0{10}/.test(k))) {
      throw new ConfigError("Use real Turnstile credentials on public networks");
    }
    turnstile = { siteKey, secret, origin };
  }
  if (production && role === "signer" && !turnstile) throw new ConfigError("Turnstile is required on a public signer");
  const bindAlertTo = str(env, "BIND_ALERT_TO", "");
  if (bindAlertTo && !/^(telegram|discord):[1-9][0-9]{0,19}$/.test(bindAlertTo)) {
    throw new ConfigError("BIND_ALERT_TO must be telegram:<numeric user id> or discord:<numeric user id>");
  }
  const alertBot = bindAlertTo.startsWith("discord:") ? env.DISCORD_TOKEN : env.TELEGRAM_TOKEN;
  const linkingConfigured = !production || Boolean(attesterSocket && turnstile && bindAlertTo && alertBot?.trim());
  if (bindSecret && !linkingConfigured) {
    warnings.push("New links paused. Configure ATTESTER_SOCKET, Turnstile, BIND_ALERT_TO and the corresponding bot.");
  }
  let trustProxyHops = int(env, "TRUST_PROXY_HOPS", 0);
  if ((env.TRUST_PROXY_HOPS ?? "") === "" && bool(env, "TRUST_PROXY", false)) {
    trustProxyHops = 1;
    warnings.push("TRUST_PROXY is deprecated: use TRUST_PROXY_HOPS=<number of proxies> (TRUST_PROXY=true is read as 1)");
  }
  if (trustProxyHops > 10) throw new ConfigError("TRUST_PROXY_HOPS must be at most 10");
  const minGas = str(env, "MIN_GAS_BALANCE_UGNOT", "500000");
  if (!/^\d{1,18}$/.test(minGas)) throw new ConfigError("MIN_GAS_BALANCE_UGNOT must be a non-negative integer (ugnot)");
  const gasPrice = parseGasPrice(str(env, "GAS_PRICE", "0.001"));
  const maxPer1000 = int(env, "MAX_GAS_PRICE_UGNOT_PER_1000", 15, 1);
  if (gasPrice.amount * 1000n > BigInt(maxPer1000) * gasPrice.gas) {
    warnings.push("GAS_PRICE is above MAX_GAS_PRICE_UGNOT_PER_1000: every transaction will be refused");
  }
  if (!["debug", "info", "warn", "error"].includes(logLevel)) throw new ConfigError("bad LOG_LEVEL");
  return {
    port: int(env, "PORT", 8787, 1),
    host: str(env, "HOST", "127.0.0.1"),
    trustProxyHops,
    webUrl,
    webOrigin,
    rpcUrl,
    chainId,
    realmPath,
    gnowebUrl: optUrl(env, "GNOWEB_URL", DEFAULT_GNOWEB[chainId] ?? ""),
    gnokeyPath: str(env, "GNOKEY_PATH", path.join(os.homedir(), "go", "bin", "gnokey")),
    gnokeyHome: str(env, "GNOKEY_HOME", path.join(os.homedir(), ".config", "gno")),
    gnokeyPassword: env.GNOKEY_PASSWORD ?? "",
    relayerKey: str(env, "RELAYER_KEY", "relayer"),
    attesterKey: str(env, "ATTESTER_KEY", "attester"),
    gasPrice,
    maxGasPrice: { amount: BigInt(maxPer1000), gas: 1000n },
    gasMultiplier,
    simulateGasCap: int(env, "SIMULATE_GAS_CAP", 100_000_000, 1_000_000),
    txTimeoutMs: int(env, "TX_TIMEOUT_MS", 60_000, 1000),
    dbPath: str(env, "DB_PATH", "./data/flick.sqlite"),
    bindSecret,
    turnstile,
    bindAlertTo,
    attesterSocket,
    linkingConfigured,
    bindReserve: int(env, "BIND_RESERVE_UGNOT", 1_000_000, 1),
    bindDropLimit: int(env, "BIND_DROP_UGNOT", 2_000_000, 1),
    bindIpAccounts: int(env, "BIND_IP_ACCOUNTS", 5, 1),
    bindWalletAccounts: int(env, "BIND_WALLET_ACCOUNTS", 3, 1),
    bindTokenTtlSec: int(env, "BIND_TOKEN_TTL_SEC", 600, 60),
    intentTtlSec: int(env, "INTENT_TTL_SEC", 900, 60),
    intentPollMs: int(env, "INTENT_POLL_MS", 5000, 500),
    historyFrom: int(env, "FLICK_HISTORY_FROM", 0),
    keeperIntervalMs: int(env, "KEEPER_INTERVAL_MS", 300_000, 0),
    keeperEnabled: bool(env, "KEEPER_ENABLED", true),
    rpcProxyEnabled: bool(env, "RPC_PROXY_ENABLED", true),
    discordToken: (env.DISCORD_TOKEN ?? "").trim(),
    discordAppId: env.DISCORD_APP_ID ?? "",
    discordGuildId: env.DISCORD_GUILD_ID ?? "",
    telegramToken: (env.TELEGRAM_TOKEN ?? "").trim(),
    discordInviteUrl: optUrl(env, "DISCORD_INVITE_URL"),
    telegramBotUrl: optUrl(env, "TELEGRAM_BOT_URL"),
    minGasBalanceUgnot: BigInt(minGas),
    warnings,
    logLevel: logLevel as Config["logLevel"],
  };
}

/** Checks that need to hold before the bots can issue bind tokens. */
export function assertBindSecret(cfg: Config): void {
  if (Buffer.byteLength(cfg.bindSecret, "utf8") < 32) {
    throw new ConfigError("BIND_SECRET must be at least 32 bytes (e.g. `openssl rand -hex 32`)");
  }
}
