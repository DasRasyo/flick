import { afterEach, describe, expect, it, vi } from 'vitest';
import { allRecords, finishRecord, forgetAll, forgetRecord, upsertRecord, autoForgettable, evict, recordExpiresAt, valid, type LinkRecord } from '../src/lib/store';

const H = 3_600_000;
const rec = (p: Partial<LinkRecord> = {}): LinkRecord => ({
  id: 7,
  pubKeyHex: 'a'.repeat(64),
  seedHex: 'b'.repeat(64),
  amount: '1000000',
  fee: '30000',
  memo: '',
  sender: 'g1z2plytve3346nrmxpp3sstwy3a64zqfgm3sjsg',
  created: 1_800_000_000_000,
  expiresHours: 168,
  chainId: 'dev',
  realmPath: 'gno.land/r/test/flick',
  ...p,
});

describe('/mine auto-forget of saved links', () => {
  const r = rec();
  const expiry = r.created + 168 * H;

  it('computes the expiry from created + expiresHours', () => {
    expect(recordExpiresAt(r)).toBe(expiry);
    expect(recordExpiresAt(rec({ expiresHours: 0 }))).toBeNull();
    expect(recordExpiresAt(rec({ expiresHours: Number.NaN }))).toBeNull();
    expect(recordExpiresAt(rec({ expiresHours: undefined as unknown as number }))).toBeNull();
  });

  it('forgets only when the envelope is gone AND the expiry has passed', () => {
    expect(autoForgettable(r, true, expiry)).toBe(true);
    expect(autoForgettable(r, true, expiry + 1)).toBe(true);
  });

  it('keeps a gone link until its expiry (e.g. claimed early)', () => {
    expect(autoForgettable(r, true, expiry - 1)).toBe(false);
    expect(autoForgettable(r, true, r.created)).toBe(false);
  });

  it('keeps a link whose envelope is still on chain, even past its expiry (not refunded yet)', () => {
    expect(autoForgettable(r, false, expiry + 30 * 24 * H)).toBe(false);
  });

  it('keeps records without an id or with an unknown expiry', () => {
    expect(autoForgettable(rec({ id: null }), true, expiry + H)).toBe(false);
    expect(autoForgettable(rec({ expiresHours: 0 }), true, expiry + H)).toBe(false);
  });
});

describe('saved link records from storage', () => {
  it('accepts a well-formed record', () => {
    expect(valid(rec())).toBe(true);
    expect(valid(rec({ id: null, txHash: 'SGFzaA==' }))).toBe(true);
  });

  it('refuses a damaged record (one bad entry must not break the /mine list)', () => {
    const bad: Record<string, unknown>[] = [
      { amount: 'abc' }, { amount: '1.5' }, { amount: '' }, { amount: '1'.repeat(31) }, { amount: 5 },
      { fee: 'x' }, { memo: { a: 1 } }, { memo: undefined }, { sender: 5 },
      { created: 1e20 }, { created: Number.NaN }, { created: -1 }, { created: '1' },
      { expiresHours: '168' }, { expiresHours: Infinity }, { txHash: 5 }, { id: 0 }, { id: 1.5 }, { pubKeyHex: 'A'.repeat(64) },
    ];
    for (const b of bad) expect(valid({ ...rec(), ...b }), JSON.stringify(b)).toBe(false);
    expect(valid(null)).toBe(false);
    expect(valid([rec()])).toBe(false);
  });
});

describe('record eviction (at most 200)', () => {
  const now = 1_900_000_000_000;
  const mk = (i: number, chainId: string, p: Partial<LinkRecord> = {}) =>
    rec({ id: i, pubKeyHex: i.toString(16).padStart(64, '0'), created: now - 10_000_000 + i, expiresHours: 720, chainId, ...p });

  it('never drops the only records of another network for links of a busier one', () => {
    const list = [mk(1, 'gnoland-1'), ...Array.from({ length: 200 }, (_, i) => mk(i + 2, 'test-onyx'))];
    const out = evict(list, now, 200);
    expect(out).toHaveLength(200);
    expect(out.some((r) => r.chainId === 'gnoland-1')).toBe(true);
    expect(out.some((r) => r.id === 2)).toBe(false); // the oldest testnet link went instead
  });

  it('drops links whose expiry has passed first', () => {
    // Newer than every other record, but already past its expiry.
    const expired = mk(500, 'test-onyx', { created: now - 5000, expiresHours: 0.001 });
    const list = [...Array.from({ length: 200 }, (_, i) => mk(i + 1, 'test-onyx')), expired];
    const out = evict(list, now, 200);
    expect(out.some((r) => r.id === 500)).toBe(false);
    expect(out.some((r) => r.id === 1)).toBe(true);
  });

  it('leaves short lists alone', () => {
    const list = [mk(1, 'dev'), mk(2, 'dev')];
    expect(evict(list, now, 200)).toBe(list);
  });
});

describe('saving a link through a delayed wallet response', () => {
  const pending = rec({ id: null });
  function browser() {
    let value: string | null = null;
    const localStorage = {
      getItem: () => value,
      setItem: vi.fn((_k: string, s: string) => { value = s; }),
    };
    vi.stubGlobal('window', { localStorage });
    return localStorage;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    forgetRecord(pending.pubKeyHex);
  });

  it('keeps all 200 saved links if a new approval is rejected', () => {
    const storage = browser();
    const full = Array.from({ length: 200 }, (_, i) =>
      rec({ id: i + 1, created: pending.created - 200 + i, pubKeyHex: i.toString(16).padStart(64, '0') }));
    storage.setItem('flick.links.v1', JSON.stringify(full));
    expect(upsertRecord(pending)).toBe(true);
    expect(forgetRecord(pending.pubKeyHex)).toBe(true);
    expect(allRecords()).toEqual(full);
    expect(upsertRecord(pending)).toBe(true);
    expect(finishRecord(rec({ id: 201 }))).toBe(true);
    expect(allRecords()).toHaveLength(200);
    expect(allRecords()[0]?.id).toBe(201);
  });

  it('never replaces existing links when the browser fails to read them', () => {
    const storage = browser();
    const older = rec({ pubKeyHex: 'c'.repeat(64) });
    upsertRecord(older);
    const read = vi.spyOn(storage, 'getItem').mockImplementation(() => { throw new Error('unavailable'); });
    expect(upsertRecord(pending)).toBe(false);
    expect(forgetAll(older.chainId, older.realmPath)).toBe(false);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    read.mockRestore();
    expect(allRecords()).toEqual([pending, older]);
    expect(finishRecord(rec())).toBe(true);
    expect(allRecords()).toEqual([rec(), older]);
  });

  it('retains the link in memory when writes fail and reports that it is temporary', () => {
    browser().setItem.mockImplementation(() => { throw new Error('quota'); });
    expect(upsertRecord(pending)).toBe(false);
    expect(finishRecord(rec())).toBe(false);
    expect(allRecords()).toEqual([rec()]);
    expect(forgetAll(pending.chainId, pending.realmPath)).toBe(true);
    expect(allRecords()).toEqual([]);
  });

  it('does not recreate a link forgotten before the transaction finished', () => {
    browser();
    expect(upsertRecord(pending)).toBe(true);
    forgetAll(pending.chainId, pending.realmPath);
    expect(finishRecord(rec())).toBe(false);
    expect(allRecords()).toEqual([]);
  });

  it('keeps the number resolved by My Flicks when the original read times out', () => {
    browser();
    upsertRecord(pending);
    upsertRecord(rec());
    finishRecord({ ...pending, txHash: 'hash' });
    expect(allRecords()).toEqual([rec({ txHash: 'hash' })]);
  });

  it('reports failed deletion instead of repeatedly hiding and reloading the record', () => {
    const storage = browser();
    upsertRecord(rec());
    storage.setItem.mockImplementation(() => { throw new Error('read only'); });
    expect(forgetRecord(pending.pubKeyHex)).toBe(false);
    expect(allRecords()).toEqual([rec()]);
  });
});
