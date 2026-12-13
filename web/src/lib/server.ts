// Client for the Flick server (relayer + bot API). Only the claim signature,
// envelope id and recipient address are ever sent; never the link secret.

import type { FlickConfig } from './config';
import type { Key } from '../i18n';
import { fetchJson } from './util';
import { toUgnot } from './ugnot';

export class ServerError extends Error {
  constructor(
    /** The server's English `error` text: shown only when `code` is unknown (see serverErrorKey). */
    message: string,
    readonly status: number,
    /** Machine-readable error code from the server body (`{code}`), e.g. "relay_unfunded". */
    readonly code = '',
    /** Finer cause for claim_rejected / bind_rejected (`{reason}`), e.g. "bad_recipient". */
    readonly reason = '',
  ) {
    super(message);
    this.name = 'ServerError';
  }
}

/**
 * Server error codes caused by the relay itself (not by the claim): the
 * signed claim is still valid, so /c may offer "Submit it myself with Adena".
 */
export const RELAY_SIDE_CODES: ReadonlySet<string> = new Set([
  'relay_unfunded',
  'chain_unavailable',
  'busy',
  'gas_price_high',
  'fee_too_low',
  'not_configured',
  'broadcast_failed',
  'internal',
]);

const CODE_KEYS: Record<string, Key> = {
  relay_unfunded: 'server.err.unfunded',
  chain_unavailable: 'server.err.chainDown',
  busy: 'server.err.busy',
  gas_price_high: 'server.err.gasHigh',
  fee_too_low: 'server.err.feeTooLow',
  not_configured: 'server.err.unavailable',
  broadcast_failed: 'server.err.unavailable',
  internal: 'server.err.unavailable',
  bad_response: 'server.err.unavailable',
  claim_in_progress: 'server.err.claimInProgress',
  // Sent, not yet confirmed: it may still land, so never offer self-submit (not in RELAY_SIDE_CODES).
  claim_pending: 'server.err.claimPending',
  claim_rejected: 'server.err.claimRejected',
  bind_rejected: 'server.err.bindRejected',
  link_paused: 'server.err.linkPaused',
  turnstile_invalid: 'server.err.verifyFailed',
  turnstile_unavailable: 'server.err.verifyUnavailable',
  link_code_expired: 'server.err.codeExpired',
  link_code_wrong: 'server.err.codeWrong',
  link_code_wait: 'server.err.codeWait',
  link_code_unreachable: 'server.err.codeUnreachable',
  already_bound: 'server.err.alreadyBound',
  token_expired: 'server.err.tokenExpired',
  token_used: 'server.err.tokenUsed',
  bad_token: 'server.err.badToken',
  sender_set: 'confirm.err.otherWallet',
  intent_expired: 'server.err.intentExpired',
  not_pending: 'server.err.notPending',
  bad_signature: 'server.err.badSignature',
  bad_address: 'server.err.badAddress',
  rate_limited: 'server.err.rateLimited',
  not_found: 'server.err.notFound',
};

const REASON_KEYS: Record<string, Record<string, Key>> = {
  claim_rejected: {
    gone: 'claim.err.gone',
    bad_signature: 'server.err.badSignature',
    bad_recipient: 'server.err.badRecipient',
    session_key: 'server.err.sessionKey',
  },
  bind_rejected: {
    already_bound: 'server.err.alreadyBound',
    attester: 'server.err.attester',
    bad_address: 'server.err.badAddress',
    bad_handle: 'server.err.badHandle',
  },
};

/**
 * Translation key for a server error, from its `code` (and `reason`), or
 * null when the code is unknown (then the server's text is the fallback).
 * Never returns a key that embeds the server's English text.
 */
export function serverErrorKey(e: ServerError): Key | null {
  if (e.status === 0) return 'server.err.network';
  const byReason = REASON_KEYS[e.code]?.[e.reason];
  if (byReason) return byReason;
  const byCode = CODE_KEYS[e.code];
  if (byCode) return byCode;
  if (e.status === 404) return 'server.err.notFound';
  if (e.status === 429) return 'server.err.rateLimited';
  if (e.status >= 500) return 'server.err.unavailable';
  return null;
}

async function request<T>(cfg: FlickConfig, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  let res: Response;
  let json: unknown;
  try {
    ({ res, json } = await fetchJson(cfg.serverUrl + path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    }, 60_000));
  } catch {
    throw new ServerError('network', 0);
  }
  if (!res.ok) {
    const msg = json && typeof json === 'object' && typeof (json as { error?: unknown }).error === 'string'
      ? (json as { error: string }).error
      : `HTTP ${res.status}`;
    const code = json && typeof json === 'object' && typeof (json as { code?: unknown }).code === 'string'
      ? (json as { code: string }).code.slice(0, 64)
      : '';
    const reason = json && typeof json === 'object' && typeof (json as { reason?: unknown }).reason === 'string'
      ? (json as { reason: string }).reason.slice(0, 64)
      : '';
    throw new ServerError(msg.slice(0, 300), res.status, code, reason);
  }
  return json as T;
}

export interface ClaimResult {
  txHash: string;
  height: number | string;
}

/**
 * True when the relay itself could not submit (unreachable, 5xx, out of gas
 * money, gas fee above the link's relay fee, …): the claim is still valid and
 * the recipient may submit it with their own wallet. False for refusals of
 * the claim itself (claim_rejected, claim_in_progress, bad_*, not_found, 429).
 */
export function isRelayUnavailable(e: unknown): boolean {
  if (!(e instanceof ServerError)) return false;
  if (e.status === 0 || RELAY_SIDE_CODES.has(e.code)) return true;
  return e.status >= 500 && !e.code;
}

export async function relayClaim(cfg: FlickConfig, id: number, to: string, sig: string): Promise<ClaimResult> {
  const result = await request<ClaimResult | null>(cfg, 'POST', '/relay/claim', { id, to, sig });
  // An incomplete success response is inconclusive. Watch the chain before retrying.
  if (typeof result?.txHash !== 'string' || !result.txHash.trim()) throw new ServerError('missing receipt', 0);
  return result;
}

export interface Intent {
  id: string;
  platform: string;
  recipientHandle: string;
  recipientName: string;
  /** Real platform username (shown as @username), if the server provides one. */
  recipientUsername: string;
  senderName: string;
  senderUsername: string;
  amount: bigint;
  memo: string;
  status: string;
  recipientBound: boolean;
  recipientAddress?: string;
  /** unix seconds, or null if unknown */
  expiresAt: number | null;
}

function toUnixSeconds(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : v;
  if (typeof v === 'string' && v) {
    if (/^\d+$/.test(v)) return toUnixSeconds(Number(v));
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return Math.floor(t / 1000);
  }
  return null;
}

export async function getIntent(cfg: FlickConfig, id: string): Promise<Intent> {
  return parseIntent(await request<unknown>(cfg, 'GET', `/api/intent/${encodeURIComponent(id)}`), id);
}

/**
 * Checks the shape of an intent body: anything unusable (not an object, no
 * recipient, no status, an amount that is not a positive whole number of
 * ugnot) is a server error (502, `bad_response`), never a raw JS error.
 */
export function parseIntent(body: unknown, id: string): Intent {
  const bad = () => new ServerError('bad response', 502, 'bad_response');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad();
  const r = body as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if ((r.id !== undefined && r.id !== id) || !str(r.recipientHandle) || !str(r.status).trim()) throw bad();
  let amount: bigint;
  try {
    amount = toUgnot(r.amount);
  } catch {
    throw bad();
  }
  if (amount <= 0n) throw bad();
  return {
    id: str(r.id) || id,
    platform: str(r.platform),
    recipientHandle: str(r.recipientHandle),
    recipientName: str(r.recipientName),
    recipientUsername: str(r.recipientUsername),
    senderName: str(r.senderName),
    senderUsername: str(r.senderUsername),
    amount,
    memo: str(r.memo),
    status: str(r.status),
    recipientBound: r.recipientBound === true,
    recipientAddress: str(r.recipientAddress) || undefined,
    expiresAt: toUnixSeconds(r.expiresAt),
  };
}

/**
 * Registers the connected wallet as this intent's sender (set-once) before
 * signing, so the bot knows whose IntentStatus to watch. 409 = already used
 * from another wallet.
 */
export async function registerIntentSender(cfg: FlickConfig, id: string, address: string): Promise<void> {
  const result = await request<{ ok?: boolean } | null>(cfg, 'POST', `/api/intent/${encodeURIComponent(id)}/sender`, { address });
  if (result?.ok !== true) throw new ServerError('missing sender acknowledgement', 502, 'bad_response');
}

export interface LinkResult {
  txHash: string;
  /** Waiting Flicks paid out by the Bind itself. */
  delivered: number;
  /** Flicks still waiting after the Bind and the server's first delivery attempt. */
  remaining: number | null;
  /** True only when the realm's daily cap for new addresses holds the remaining ones. */
  remainingCapped: boolean;
  /** The handle already received at this address (a retry after a lost answer): nothing was sent now. */
  alreadyLinked: boolean;
}

/** A non-negative integer count from a JSON field (number or numeric string), else 0. */
function count(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** Parses the body of `POST /api/link`. */
export function parseLinkResult(r: Record<string, unknown>): LinkResult {
  return {
    txHash: typeof r.txHash === 'string' ? r.txHash : '',
    delivered: count(r.delivered) ?? 0,
    remaining: count(r.remaining),
    remainingCapped: r.remainingCapped === true,
    alreadyLinked: r.alreadyLinked === true,
  };
}

export async function postLink(cfg: FlickConfig, token: string, address: string, proof?: string, code?: string): Promise<LinkResult> {
  const data = await request<Record<string, unknown> | null>(cfg, 'POST', '/api/link', { token, address, proof, code });
  if (!data || (data.alreadyLinked !== true && !(typeof data.txHash === 'string' && data.txHash.trim()))) {
    throw new ServerError('missing link acknowledgement', 502, 'bad_response');
  }
  return parseLinkResult(data);
}
