// Links the sender created, kept ONLY in this browser's localStorage so they
// can be found and re-shared later. Status checks use public IDs. Never send the seed.

export interface LinkRecord {
  /** Envelope id; null while the transaction result is still being resolved. */
  id: number | null;
  pubKeyHex: string;
  seedHex: string;
  amount: string; // ugnot
  fee: string; // ugnot
  memo: string;
  sender: string;
  created: number; // ms
  expiresHours: number;
  chainId: string;
  realmPath: string;
  txHash?: string;
}

const KEY = 'flick.links.v1';
const MAX_RECORDS = 200;

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Latest time a JS Date can hold (ms): later values make formatting throw. */
const MAX_DATE_MS = 8.64e15;

/**
 * A record from storage is used only if every field has the expected type, so
 * one damaged or hand-edited entry can't break the /mine list.
 */
export function valid(r: unknown): r is LinkRecord {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  const o = r as Record<string, unknown>;
  const str = (v: unknown) => typeof v === 'string';
  return (
    (o.id === null || (typeof o.id === 'number' && Number.isSafeInteger(o.id) && o.id > 0)) &&
    str(o.pubKeyHex) && /^[0-9a-f]{64}$/.test(o.pubKeyHex as string) &&
    str(o.seedHex) && /^[0-9a-f]{64}$/.test(o.seedHex as string) &&
    str(o.amount) && /^\d{1,30}$/.test(o.amount as string) &&
    str(o.fee) && /^\d{1,30}$/.test(o.fee as string) &&
    str(o.memo) && str(o.sender) && str(o.chainId) && str(o.realmPath) &&
    typeof o.created === 'number' && Number.isFinite(o.created) && o.created >= 0 && o.created <= MAX_DATE_MS &&
    // Unknown expiry (undefined) is allowed: the record is then never auto-forgotten.
    (o.expiresHours === undefined || (typeof o.expiresHours === 'number' && Number.isFinite(o.expiresHours))) &&
    (o.txHash === undefined || str(o.txHash))
  );
}

// Keep unsaved creations available during in-app navigation even when the
// browser exposes localStorage but refuses writes (e.g. quota exceeded).
let temporary: LinkRecord[] = [];

// A failed read must never turn into an empty list on the next write.
function storedRecords(s: Storage | null): LinkRecord[] | null {
  if (!s) return [];
  try {
    const raw = JSON.parse(s.getItem(KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter(valid) : null;
  } catch {
    return null;
  }
}

export function allRecords(): LinkRecord[] {
  const pending = new Set(temporary.map(r => r.pubKeyHex));
  return [...temporary, ...(storedRecords(storage()) ?? []).filter(r => !pending.has(r.pubKeyHex))];
}

/**
 * Keeps at most MAX_RECORDS. What goes first: links eligible for refund
 * (oldest first), then the oldest link of the
 * network/contract with the most records, so links on one network (testnet
 * trials) never push out the only records of another (mainnet).
 */
export function evict(list: LinkRecord[], nowMs: number, max = MAX_RECORDS): LinkRecord[] {
  if (list.length <= max) return list;
  const out = [...list];
  const oldest = (pred: (r: LinkRecord) => boolean): number => {
    let at = -1;
    out.forEach((r, i) => {
      if (pred(r) && (at < 0 || r.created < out[at]!.created)) at = i;
    });
    return at;
  };
  while (out.length > max) {
    let at = oldest((r) => {
      const exp = recordExpiresAt(r);
      return r.id !== null && exp !== null && exp <= nowMs;
    });
    if (at < 0) {
      const counts = new Map<string, number>();
      for (const r of out) counts.set(`${r.chainId} ${r.realmPath}`, (counts.get(`${r.chainId} ${r.realmPath}`) ?? 0) + 1);
      let big = '';
      for (const [k, n] of counts) if (!big || n > (counts.get(big) ?? 0)) big = k;
      at = oldest((r) => `${r.chainId} ${r.realmPath}` === big);
    }
    out.splice(at, 1);
  }
  return out;
}

function save(s: Storage | null, list: LinkRecord[], max = MAX_RECORDS): boolean {
  if (!s) return false;
  try {
    s.setItem(KEY, JSON.stringify(evict(list, Date.now(), max)));
    return true;
  } catch {
    return false;
  }
}

export function recordsFor(chainId: string, realmPath: string): LinkRecord[] {
  return allRecords()
    .filter((r) => r.chainId === chainId && r.realmPath === realmPath)
    .sort((a, b) => b.created - a.created);
}

/** Inserts or updates a record, matched by link public key. */
export function upsertRecord(rec: LinkRecord): boolean {
  const others = (r: LinkRecord) => r.pubKeyHex !== rec.pubKeyHex;
  const s = storage();
  const stored = storedRecords(s);
  // A new approval gets a staging slot. Applying the normal eviction policy
  // before the wallet answers would discard an older link even on rejection.
  const max = rec.id === null && !rec.txHash ? MAX_RECORDS + 1 : MAX_RECORDS;
  const saved = stored !== null && save(s, [rec, ...stored.filter(others)], max);
  temporary = temporary.filter(others);
  if (!saved) temporary = evict([{ ...rec }, ...temporary], Date.now(), max);
  return saved;
}

/** A delayed wallet response must not restore a forgotten link or erase an id resolved by My Flicks. */
export function finishRecord(rec: LinkRecord): boolean {
  const current = allRecords().find(r => r.pubKeyHex === rec.pubKeyHex);
  if (!current) return false;
  return upsertRecord({ ...rec, id: rec.id ?? current.id });
}

function removeRecords(match: (r: LinkRecord) => boolean): boolean {
  const s = storage();
  const stored = storedRecords(s);
  if (stored === null || (stored.some(match) && !save(s, stored.filter(r => !match(r))))) return false;
  temporary = temporary.filter(r => !match(r));
  return true;
}

export function forgetRecord(pubKeyHex: string): boolean {
  return removeRecords(r => r.pubKeyHex === pubKeyHex);
}

/** Estimated earliest refund time (ms), or null if unknown. Claims work until refund. */
export function recordExpiresAt(rec: LinkRecord): number | null {
  const hours = rec.expiresHours;
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0) return null;
  return rec.created + hours * 3_600_000;
}

/**
 * True when /mine may forget a record by itself: its envelope is gone on chain
 * (claimed, cancelled or refunded: `EnvelopeOf` returned nothing) AND the link's
 * expiry has passed. A record whose id is not known yet, whose envelope is
 * still there, or whose expiry is unknown or still ahead is kept.
 */
export function autoForgettable(rec: LinkRecord, envelopeGone: boolean, nowMs: number): boolean {
  if (rec.id === null || !envelopeGone) return false;
  const exp = recordExpiresAt(rec);
  return exp !== null && nowMs >= exp;
}

export function forgetAll(chainId: string, realmPath: string): boolean {
  return removeRecords(r => r.chainId === chainId && r.realmPath === realmPath);
}
