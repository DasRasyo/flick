// Minimal Tendermint2 JSON-RPC client for reads (abci_query) and tx lookup.

import type { FlickConfig } from './config';
import { fetchJson } from './util';
import { base64ToText, textToBase64 } from './qeval';

export class RpcError extends Error {
  constructor(
    message: string,
    readonly kind: 'network' | 'query' | 'format',
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

let nextId = 1;
const TIMEOUT_MS = 15_000;

async function call<T>(url: string, method: string, params: Record<string, unknown>): Promise<T> {
  let res: Response;
  let json: unknown;
  try {
    ({ res, json } = await fetchJson(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    }, TIMEOUT_MS));
  } catch {
    throw new RpcError('network unreachable', 'network');
  }
  if (!res.ok) throw new RpcError(`RPC HTTP ${res.status}`, 'network');
  if (!json || typeof json !== 'object') throw new RpcError('RPC returned invalid JSON', 'format');
  const body = json as { result?: T; error?: { message?: string; data?: string } };
  if (body.error) throw new RpcError(body.error.data || body.error.message || 'RPC error', 'query');
  if (body.result === undefined) throw new RpcError('RPC returned no result', 'format');
  return body.result;
}

interface AbciQueryResult {
  response: {
    ResponseBase: { Error: unknown; Data: string | null; Log?: string };
  };
}

function readUrl(cfg: FlickConfig): string {
  return cfg.rpcProxy ? `${cfg.serverUrl}/api/rpc` : cfg.rpcUrl;
}

/** Runs an abci_query and returns the response data as text. */
export async function abciQuery(cfg: FlickConfig, path: string, data: string): Promise<string> {
  const r = await call<AbciQueryResult>(readUrl(cfg), 'abci_query', { path, data: textToBase64(data) });
  const base = r?.response?.ResponseBase;
  if (!base) throw new RpcError('unexpected abci_query response', 'format');
  if (base.Error) {
    throw new RpcError(cleanLog(base.Log) || 'query failed', 'query');
  }
  return base.Data ? base64ToText(base.Data) : '';
}

/** Evaluates `<realmPath>.<expr>` with vm/qeval. */
export function qeval(cfg: FlickConfig, expr: string): Promise<string> {
  return abciQuery(cfg, 'vm/qeval', `${cfg.realmPath}.${expr}`);
}

export interface TxEvent {
  '@type'?: string;
  type?: string;
  pkg_path?: string;
  attrs?: { key: string; value: string }[];
}

export interface TxResult {
  height: string;
  tx_result: { ResponseBase: { Error: unknown; Data: string | null; Events: TxEvent[] | null; Log?: string } };
}

/** Looks up a committed tx by its base64 or hexadecimal hash through the configured read route. */
export async function getTx(cfg: FlickConfig, hashB64: string, requireReceipt = false): Promise<TxResult> {
  // Some providers display a hex digest. tm2 expects the raw bytes in base64.
  const hash = /^[0-9a-f]{64}$/i.test(hashB64)
    ? btoa(hashB64.match(/../g)!.map(pair => String.fromCharCode(parseInt(pair, 16))).join(''))
    : hashB64;
  const result = await call<TxResult & { hash?: string }>(readUrl(cfg), 'tx', { hash });
  if (requireReceipt && (!Number.isSafeInteger(Number(result.height)) || Number(result.height) < 1)) {
    throw new RpcError('Missing transaction height', 'format');
  }
  if ((requireReceipt || cfg.rpcProxy || result.hash !== undefined) && result.hash !== hash) {
    throw new RpcError('Mismatched transaction hash', 'format');
  }
  return result;
}

function cleanLog(log: string | undefined): string {
  if (!log) return '';
  const m = /VM panic: ([^\n]+)/.exec(log) || /s:"([^"]+)"/.exec(log);
  return (m?.[1] ?? log.split('\n')[0] ?? '').slice(0, 200);
}
