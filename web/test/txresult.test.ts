import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/lib/config';
import dev from '../public/config.json';
import { confirmedEvent, matchesEvent, chainErrorMessage, createdEnvelopeId, isInsufficientFunds, returnedInt } from '../src/lib/txresult';

// deliver_tx captured from the local chain (CreateLink, envelope 1).
const DELIVER = {
  ResponseBase: {
    Error: null,
    Data: 'KDEgaW50NjQpCgo=',
    Events: [
      { '@type': '/bank.TransferEvent', from: 'g1x', to: 'g1y', coins: '1020000ugnot' },
      {
        '@type': '/tm.Event',
        type: 'Created',
        attrs: [
          { key: 'id', value: '1' },
          { key: 'kind', value: 'link' },
        ],
        pkg_path: 'gno.land/r/test/flick',
      },
    ],
  },
};

describe('tx result helpers', () => {
  it('reads the return value', () => {
    expect(returnedInt('KDEgaW50NjQpCgo=')).toBe(1n);
    expect(returnedInt('(12 int64)')).toBe(12n);
    expect(returnedInt('')).toBeNull();
    expect(returnedInt(undefined)).toBeNull();
  });

  it('finds the created envelope id from data or events', () => {
    expect(createdEnvelopeId(DELIVER, 'gno.land/r/test/flick')).toBe(1);
    const noData = { ResponseBase: { ...DELIVER.ResponseBase, Data: null } };
    expect(createdEnvelopeId(noData, 'gno.land/r/test/flick')).toBe(1);
    expect(createdEnvelopeId(noData, 'gno.land/r/other/flick')).toBeNull();
    expect(createdEnvelopeId({}, 'x')).toBeNull();
    expect(createdEnvelopeId(undefined, 'x')).toBeNull();
  });

  it('ignores return data and events in a failed creation receipt', () => {
    const path = 'gno.land/r/test/flick';
    expect(createdEnvelopeId({ ResponseBase: { ...DELIVER.ResponseBase, Error: 'out of gas' } }, path)).toBeNull();
    expect(createdEnvelopeId({ responseBase: { events: DELIVER.ResponseBase.Events, error: 'failed' } }, path)).toBeNull();
  });

  it('uses the same safe integer boundary for event IDs and return values', () => {
    const event = (id: string) => ({ events: [{ type: 'Created', pkg_path: 'x', attrs: [{ key: 'id', value: id }] }] });
    expect(createdEnvelopeId(event('9007199254740991'), 'x')).toBe(Number.MAX_SAFE_INTEGER);
    expect(createdEnvelopeId(event('9007199254740992'), 'x')).toBeNull();
  });

  it('requires the emitting package on a Created event', () => {
    const event = { type: 'Created', attrs: [{ key: 'id', value: '1' }] };
    expect(createdEnvelopeId({ events: [event] }, 'gno.land/r/test/flick')).toBeNull();
  });

  it('ignores incomplete event entries without losing later valid events', () => {
    const broken = [null, { type: 'Created', attrs: {} }, { type: 'Created', attrs: [null, { key: 'id', value: 7 }] }];
    expect(createdEnvelopeId({ events: broken }, 'x')).toBeNull();
    expect(createdEnvelopeId({ events: [...broken, ...DELIVER.ResponseBase.Events] }, 'gno.land/r/test/flick')).toBe(1);
  });

  it('requires every field on the same successful event from this contract', () => {
    const path = 'gno.land/r/test/flick';
    const fields = { id: '1', kind: 'link' };
    expect(matchesEvent(DELIVER, path, 'Created', fields)).toBe(true);
    expect(matchesEvent(DELIVER, path, 'Cancelled', fields)).toBe(false);
    expect(matchesEvent(DELIVER, 'other', 'Created', fields)).toBe(false);
    expect(matchesEvent({ ...DELIVER.ResponseBase, Error: {} }, path, 'Created', fields)).toBe(false);
    const events = Object.entries(fields).map(([key, value]) => ({ pkg_path: path, type: 'Created', attrs: [{ key, value }] }));
    expect(matchesEvent({ events }, path, 'Created', fields)).toBe(false);
  });

  it('rejects a receipt returned for another transaction by the read proxy', async () => {
    const cfg = { ...parseConfig(dev), rpcProxy: true };
    vi.stubGlobal('fetch', async () => Response.json({ result: { hash: 'wrong', tx_result: DELIVER } }));
    try {
      expect(await confirmedEvent(cfg, { hash: 'ab'.repeat(32) }, 'Created', {id: '1'})).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });

  it('checks hash-only replies by transaction and never infers delivery from a missing result', async () => {
    const cfg = parseConfig(dev);
    const tx = { hash: 'ff'.repeat(32) };
    const fields = { id: '1' };
    const fetchTx = vi.fn(async (_url: string, init: RequestInit) =>
      Response.json({ result: { hash: JSON.parse(String(init.body)).params.hash, tx_result: DELIVER } }));
    vi.stubGlobal('fetch', fetchTx);
    try {
      expect(await confirmedEvent({ ...cfg, rpcProxy: true }, tx, 'Created', fields)).toBe(true);
      expect(fetchTx.mock.calls[0]![0]).toBe(cfg.serverUrl + '/api/rpc');
      fetchTx.mockClear();
      expect(await confirmedEvent(cfg, tx, 'Created', fields)).toBe(true);
      const body = JSON.parse(String(fetchTx.mock.calls[0]![1].body));
      expect(body.params.hash).toBe(btoa('\xff'.repeat(32)));
      expect(await confirmedEvent(cfg, tx, 'Cancelled', fields)).toBe(false);
      fetchTx.mockRejectedValueOnce(new Error('RPC unavailable'));
      expect(await confirmedEvent(cfg, tx, 'Created', fields)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('extracts realm panic messages', () => {
    const log = '--= Error =--\nData: &errors.errorString{s:"relay fee below minimum: 20000ugnot"}\nMsg Traces:\n VM panic: relay fee below minimum: 20000ugnot\nStacktrace:\n...';
    expect(chainErrorMessage({ error: {}, log })).toBe('relay fee below minimum: 20000ugnot');
    expect(chainErrorMessage('VM panic: "memo too long"\nStacktrace:')).toBe('memo too long');
    expect(chainErrorMessage('Data: &errors.errorString{s:"invalid signature"}')).toBe('invalid signature');
    expect(chainErrorMessage({ log: 'insufficient funds error: 1ugnot < 2ugnot' })).toBe('insufficient funds');
    expect(chainErrorMessage(null)).toBe('');
  });

  it('detects insufficient funds', () => {
    expect(isInsufficientFunds({ log: 'insufficient coins' })).toBe(true);
    expect(isInsufficientFunds({ log: 'VM panic: memo too long' })).toBe(false);
  });
});
