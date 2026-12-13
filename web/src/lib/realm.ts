// Typed read access to the Flick realm (vm/qeval). Formats per docs/api.md.

import type { FlickConfig } from './config';
import { goStringArg, intArg, parseQevalJSON, parseQevalString } from './qeval';
import { qeval } from './rpc';
import { toUgnot } from './ugnot';

export interface Envelope {
  id: number;
  kind: 'link' | 'handle';
  sender: string;
  amount: bigint;
  fee: bigint;
  created: number;
  expires: number;
  expired: boolean;
  key: string;
  memo: string;
}

export interface RealmConfig {
  admin: string;
  paused: boolean;
  pkgPath: string;
  appURL: string;
  maxAmount: bigint;
  minAmount: bigint;
  minFee: bigint;
  defaultExpiryHours: number;
  maxExpiryHours: number;
}

export interface Stats {
  envelopes: number;
  open: number;
  delivered: bigint;
  deliveries: number;
  senders: number;
  handles: number;
}

export interface Binding {
  address: string;
  boundAt: number;
  attester: string;
  /** Young binding: direct deliveries count toward the realm's daily bind cap. */
  probation: boolean;
}

export interface PayStatus {
  total: bigint;
  count: number;
  lastPayer: string;
  lastAt: number;
}

export interface IntentStatus {
  sender: string;
  handle: string;
  amount: bigint;
  envelope: number;
  direct: boolean;
  at: number;
}

type Raw = Record<string, unknown>;

const num = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('bad number in realm data');
  return v;
};
const s = (v: unknown): string => (typeof v === 'string' ? v : '');

export function toEnvelope(r: Raw): Envelope {
  const kind = r.kind === 'handle' ? 'handle' : 'link';
  return {
    id: num(r.id),
    kind,
    sender: s(r.sender),
    amount: toUgnot(r.amount),
    fee: toUgnot(r.fee),
    created: num(r.created),
    expires: num(r.expires),
    expired: r.expired === true,
    key: s(r.key),
    memo: s(r.memo),
  };
}

export async function getRealmConfig(cfg: FlickConfig): Promise<RealmConfig> {
  const r = parseQevalJSON<Raw>(await qeval(cfg, 'Config()'));
  if (!r) throw new Error('realm returned no config');
  return {
    admin: s(r.admin),
    paused: r.paused === true,
    pkgPath: s(r.pkgPath),
    appURL: s(r.appURL),
    maxAmount: toUgnot(r.maxAmount),
    minAmount: toUgnot(r.minAmount),
    minFee: toUgnot(r.minFee),
    defaultExpiryHours: num(r.defaultExpiryHours),
    maxExpiryHours: num(r.maxExpiryHours),
  };
}

export async function getStats(cfg: FlickConfig): Promise<Stats> {
  const r = parseQevalJSON<Raw>(await qeval(cfg, 'Stats()'));
  if (!r) throw new Error('realm returned no stats');
  return {
    envelopes: num(r.envelopes),
    open: num(r.open),
    delivered: toUgnot(r.delivered),
    deliveries: num(r.deliveries),
    senders: num(r.senders),
    handles: num(r.handles),
  };
}

export async function envelopeOf(cfg: FlickConfig, id: number): Promise<Envelope | null> {
  const r = parseQevalJSON<Raw>(await qeval(cfg, `EnvelopeOf(${intArg(id)})`));
  return r ? toEnvelope(r) : null;
}

export async function envelopesBy(cfg: FlickConfig, sender: string): Promise<Envelope[]> {
  const r = parseQevalJSON<Raw[]>(await qeval(cfg, `EnvelopesBy(${goStringArg(sender)})`));
  if (!r) return [];
  if (!Array.isArray(r)) throw new Error('realm returned a non-list');
  return r.map(toEnvelope);
}

export async function payStatus(cfg: FlickConfig, to: string, ref: string): Promise<PayStatus | null> {
  const r = parseQevalJSON<Raw>(await qeval(cfg, `PayStatus(${goStringArg(to)}, ${goStringArg(ref)})`));
  if (!r) return null;
  return { total: toUgnot(r.total), count: num(r.count), lastPayer: s(r.lastPayer), lastAt: num(r.lastAt) };
}

/** Intents are stored per sender: IntentStatus(sender, id). */
export async function intentStatus(cfg: FlickConfig, sender: string, intentId: string): Promise<IntentStatus | null> {
  const r = parseQevalJSON<Raw>(await qeval(cfg, `IntentStatus(${goStringArg(sender)}, ${goStringArg(intentId)})`));
  if (!r) return null;
  return {
    sender: s(r.sender),
    handle: s(r.handle),
    amount: toUgnot(r.amount),
    envelope: num(r.envelope),
    direct: r.direct === true,
    at: num(r.at),
  };
}

export async function bindingOf(cfg: FlickConfig, handle: string): Promise<Binding | null> {
  const r = parseQevalJSON<Raw>(await qeval(cfg, `BindingOf(${goStringArg(handle)})`));
  if (!r) return null;
  return { address: s(r.address), boundAt: num(r.boundAt), attester: s(r.attester), probation: r.probation === true };
}

/** The exact claim message, as computed by the realm itself. */
export async function realmClaimMessage(cfg: FlickConfig, id: number, pubKeyHex: string, to: string): Promise<string> {
  return parseQevalString(await qeval(cfg, `ClaimMessage(${intArg(id)}, ${goStringArg(pubKeyHex)}, ${goStringArg(to)})`));
}
