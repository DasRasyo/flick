import { fetchJson } from './util.ts';
import { normalizeAddress } from './bech32.ts';

export interface DemoClaim {
  chainId: string;
  realmPath: string;
  height: number;
  hash: string;
  id: string;
  amount: string;
  to: string;
  relayer: string;
  startBalance?: '0';
}

// A recorded team claim. Only the public fields from capture-claim.mjs are used.
function readDemo(raw: unknown, chainId: string, realmPath: string): DemoClaim | undefined {
  if (raw == null) return;
  const d = raw as DemoClaim;
  const fields = ['chainId', 'realmPath', 'height', 'hash', 'id', 'amount', 'to', 'relayer', 'startBalance'];
  if (Object.keys(d).some(k => !fields.includes(k)) || d.chainId !== chainId || d.realmPath !== realmPath ||
      (d.startBalance !== undefined && d.startBalance !== '0') ||
      !Number.isSafeInteger(d.height) || d.height < 1 || typeof d.hash !== 'string' || !/^[A-F0-9]{64}$/.test(d.hash) ||
      ![d.id, d.amount].every(v => typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v)) ||
      ![d.to, d.relayer].every(v => typeof v === 'string' && normalizeAddress(v) === v) || d.to === d.relayer) {
    throw Error('config.json: invalid demoClaim or wrong deployment');
  }
  return d;
}

// Network-specific configuration. The build and the browser both validate it.

export type Network = 'dev' | 'onyx' | 'mainnet';

export interface FlickConfig {
  network: Network;
  demoClaim?: DemoClaim;
  chainId: string;
  rpcUrl: string;
  realmPath: string;
  serverUrl: string;
  gnowebUrl: string;
  /** Route chain reads through `${serverUrl}/api/rpc` (for RPCs without CORS). */
  rpcProxy: boolean;
  /** Human-readable network name used when asking Adena to add the network. */
  chainName: string;
  gasWanted: number;
  gasFeeUgnot: number;
  /** Optional explorer link template for transactions; `{hash}` is replaced (URL-encoded). */
  explorerTxUrl: string;
  /** Optional https link that adds the Flick bot to a Discord server. */
  discordInviteUrl: string;
  /** Optional https link to the Telegram bot (t.me/…); `?startgroup=flick` adds it to a group. */
  telegramBotUrl: string;
}

const DEFAULTS = {
  gasWanted: 60_000_000,
  gasFeeUgnot: 60_000,
  rpcProxy: false,
  explorerTxUrl: '',
};

const CHAIN_NAMES: Record<Network, string> = {
  dev: 'Flick local dev',
  onyx: 'Onyx testnet',
  mainnet: 'Mainnet',
};

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`config.json: "${field}" must be a non-empty string`);
  return v.trim();
}

function httpUrl(v: unknown, field: string): string {
  const s = str(v, field).replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`config.json: "${field}" is not a URL`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`config.json: "${field}" must be http(s)`);
  return s;
}

function optHttpsUrl(v: unknown, field: string): string {
  if (v === undefined || v === null || v === '') return '';
  const s = str(v, field);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`config.json: "${field}" is not a URL`);
  }
  if (u.protocol !== 'https:') throw new Error(`config.json: "${field}" must be an https URL`);
  return u.toString();
}

/** Validates a parsed config.json object and fills defaults. */
export function parseConfig(raw: unknown): FlickConfig {
  if (!raw || typeof raw !== 'object') throw new Error('config.json must be an object');
  const r = raw as Record<string, unknown>;
  const network = r.network;
  if (network !== 'dev' && network !== 'onyx' && network !== 'mainnet') {
    throw new Error('config.json: "network" must be dev, onyx or mainnet');
  }
  const realmPath = str(r.realmPath, 'realmPath');
  if (!/^gno\.land\/r\/[a-z0-9_]+(\/[a-z0-9_]+)*$/.test(realmPath)) throw new Error('config.json: bad "realmPath"');
  const chainId = str(r.chainId, 'chainId');
  if ((network === 'onyx' && chainId !== 'onyx-1') || (network === 'mainnet' && chainId !== 'gnoland-1') ||
      (network === 'dev' && (chainId === 'onyx-1' || chainId === 'gnoland-1'))) {
    throw new Error('config.json: chainId does not match network');
  }
  if (network !== 'dev' && realmPath === 'gno.land/r/test/flick') {
    throw new Error('config.json: set realmPath to the deployed realm');
  }
  const num = (v: unknown, d: number, field: string) => {
    if (v === undefined) return d;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw new Error(`config.json: "${field}" must be a positive integer`);
    return v;
  };
  if (r.rpcProxy !== undefined && typeof r.rpcProxy !== 'boolean') throw new Error('config.json: "rpcProxy" must be a boolean');
  const explorer = r.explorerTxUrl === undefined ? DEFAULTS.explorerTxUrl : str(r.explorerTxUrl, 'explorerTxUrl');
  if (explorer && !/^https?:\/\/.+\{hash\}/.test(explorer)) throw new Error('config.json: "explorerTxUrl" must be an http(s) URL containing {hash}');
  return {
    network,
    demoClaim: readDemo(r.demoClaim, chainId, realmPath),
    chainId,
    rpcUrl: httpUrl(r.rpcUrl, 'rpcUrl'),
    realmPath,
    serverUrl: httpUrl(r.serverUrl, 'serverUrl'),
    gnowebUrl: httpUrl(r.gnowebUrl, 'gnowebUrl'),
    rpcProxy: r.rpcProxy === true,
    chainName: typeof r.chainName === 'string' && r.chainName.trim() ? r.chainName.trim() : CHAIN_NAMES[network],
    gasWanted: num(r.gasWanted, DEFAULTS.gasWanted, 'gasWanted'),
    gasFeeUgnot: num(r.gasFeeUgnot, DEFAULTS.gasFeeUgnot, 'gasFeeUgnot'),
    explorerTxUrl: explorer,
    discordInviteUrl: optHttpsUrl(r.discordInviteUrl, 'discordInviteUrl'),
    telegramBotUrl: optHttpsUrl(r.telegramBotUrl, 'telegramBotUrl'),
  };
}

export async function loadConfig(): Promise<FlickConfig> {
  const { res, json } = await fetchJson('/config.json', { cache: 'no-store', credentials: 'omit' }, 15_000)
    .catch(() => { throw new Error('Could not load the site settings. Check your connection and reload.'); });
  if (!res.ok) throw new Error(`config.json: HTTP ${res.status}`);
  return parseConfig(json);
}

/** gnoweb URL of the realm page, or of one of its Render paths. */
export function gnowebRealmUrl(cfg: FlickConfig, renderPath = ''): string {
  const p = cfg.realmPath.replace(/^gno\.land/, '');
  return `${cfg.gnowebUrl}${p}${renderPath ? ':' + renderPath : ''}`;
}

export function explorerTxLink(cfg: FlickConfig, hash: string): string | null {
  if (!cfg.explorerTxUrl) return null;
  return cfg.explorerTxUrl.replace('{hash}', encodeURIComponent(hash));
}

/** "Add Flick to your Telegram group" link, or null when no bot URL is configured. */
export function telegramGroupUrl(cfg: FlickConfig): string | null {
  if (!cfg.telegramBotUrl) return null;
  const u = new URL(cfg.telegramBotUrl);
  u.searchParams.set('startgroup', 'flick');
  return u.toString();
}
