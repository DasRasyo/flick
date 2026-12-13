// Helpers to read results out of transaction responses (Adena DoContract or
// RPC `tx`), and to turn chain errors into readable messages.

import { base64ToText, parseQevalInt } from './qeval';
import type { FlickConfig } from './config';
import { getTx, type TxEvent } from './rpc';

/** Reads `(<n> int64)` from a deliverTx Data field (base64 or plain text). */
export function returnedInt(data: unknown): bigint | null {
  if (typeof data !== 'string' || data === '') return null;
  const candidates = [data];
  try {
    candidates.unshift(base64ToText(data));
  } catch {
    /* not base64 */
  }
  for (const c of candidates) {
    try {
      return parseQevalInt(c);
    } catch {
      /* try next */
    }
  }
  return null;
}

function successfulBase(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== 'object') return null;
  const d = result as Record<string, unknown>;
  const base = (d.ResponseBase ?? d.responseBase ?? d) as Record<string, unknown>;
  return d.Error || d.error || base.Error || base.error ? null : base;
}

function eventsOf(deliverTx: unknown): TxEvent[] {
  const base = successfulBase(deliverTx);
  const ev = base?.Events ?? base?.events;
  return Array.isArray(ev) ? (ev as TxEvent[]) : [];
}

/** A transaction hash or a missing envelope alone cannot tell a claim from a cancellation. */
export function matchesEvent(result: unknown, path: string, type: string, fields: Record<string, string>): boolean {
  return eventsOf(result).some(e => e?.pkg_path === path && e.type === type && Array.isArray(e.attrs) &&
    Object.entries(fields).every(([key, value]) => e.attrs?.some(a => a?.key === key && a.value === value)));
}

export async function confirmedEvent(c: FlickConfig, tx: { hash: string; deliverTx?: unknown },
  type: string, fields: Record<string, string>): Promise<boolean> {
  if (matchesEvent(tx.deliverTx, c.realmPath, type, fields)) return true;
  if (c.rpcProxy || !tx.hash) return false;
  try {
    const r = await getTx(c, tx.hash);
    return matchesEvent(r.tx_result, c.realmPath, type, fields);
  } catch {
    return false;
  }
}

/** Value of an attribute of the first event of `type` emitted by `pkgPath`. */
export function eventAttr(deliverTx: unknown, type: string, key: string, pkgPath?: string): string | null {
  for (const e of eventsOf(deliverTx)) {
    if (e?.type !== type || !Array.isArray(e.attrs)) continue;
    if (pkgPath && e.pkg_path !== pkgPath) continue;
    const a = e.attrs.find((x) => x?.key === key && typeof x.value === 'string');
    if (a) return a.value;
  }
  return null;
}

/**
 * Finds the envelope id created by a CreateLink/SendToHandle transaction:
 * first the function's return value, then the `Created` event.
 */
export function createdEnvelopeId(deliverTx: unknown, pkgPath: string): number | null {
  const base = successfulBase(deliverTx);
  if (!base) return null;
  const ret = returnedInt(base.Data ?? base.data);
  if (ret !== null && ret > 0n && ret <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(ret);
  const ev = eventAttr(deliverTx, 'Created', 'id', pkgPath);
  if (ev && /^[1-9]\d{0,15}$/.test(ev) && Number.isSafeInteger(Number(ev))) return Number(ev);
  return null;
}

/**
 * Extracts a human-readable reason from a chain error log or message, e.g.
 * "VM panic: relay fee below minimum: 20000ugnot\nStacktrace: ..." becomes
 * "relay fee below minimum: 20000ugnot".
 */
export function chainErrorMessage(err: unknown): string {
  const text = flatten(err);
  if (!text) return '';
  const vm = /VM panic:\s*([^\n]+)/.exec(text);
  if (vm && vm[1]) return unquote(vm[1]);
  const go = /errorString\{s:"((?:[^"\\]|\\.)*)"\}/.exec(text);
  if (go && go[1]) return go[1].replace(/\\n.*/s, '');
  if (/insufficient (funds|coins)/i.test(text)) return 'insufficient funds';
  if (/out of gas/i.test(text)) return 'out of gas';
  const first = text.split('\n').find((l) => l.trim() && !l.startsWith('--= ')) ?? '';
  return first.trim().slice(0, 240);
}

export function isInsufficientFunds(err: unknown): boolean {
  return /insufficient (funds|coins)|InsufficientFunds|insufficient fee/i.test(flatten(err));
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1);
  return t;
}

function flatten(v: unknown, depth = 0): string {
  if (v == null || depth > 4) return '';
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.message;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of ['log', 'Log', 'message', 'error', 'Error', 'data', 'value']) {
      if (k in o) parts.push(flatten(o[k], depth + 1));
    }
    return parts.filter(Boolean).join('\n');
  }
  return String(v);
}
