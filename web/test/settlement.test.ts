import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/lib/config';
import { checkCancellation, settlement } from '../src/lib/settlement';
import dev from '../public/config.json';

const cfg = parseConfig(dev);
const tx = { hash: 'ab'.repeat(32) };
const event = { pkg_path: cfg.realmPath, type: 'Cancelled', attrs: [{ key: 'id', value: '2' }, { key: 'sender', value: 'alice' }] };
const receipt = { hash: btoa('\xab'.repeat(32)), height: '12', tx_result: { ResponseBase: { Events: [event] } } };
const signal = new AbortController().signal;
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('cancellation evidence', () => {
  it.each([
    ['missing hash', { ...receipt, hash: undefined }],
    ['wrong hash', { ...receipt, hash: 'other' }],
    ['missing block', { ...receipt, height: '0' }],
    ['claim won the race', { ...receipt, tx_result: { ResponseBase: { Events: [{ ...event, type: 'Claimed' }] } } }],
    ['wrong sender', { ...receipt, tx_result: { ResponseBase: { Events: [{ ...event, attrs: [event.attrs[0], { key: 'sender', value: 'bob' }] }] } } }],
  ] as const)('never infers cancellation from disappearance · %s', async (_label, result) => {
    vi.useFakeTimers();
    const rpc = vi.fn(async () => Response.json({ result }));
    vi.stubGlobal('fetch', rpc);
    const refresh = vi.fn(async () => {});
    const pending = checkCancellation(cfg, tx, 2, 'alice', signal, refresh);
    await vi.runAllTimersAsync();
    expect(await pending).toBe('unknown');
    expect(refresh).toHaveBeenCalledTimes(4);
    expect(rpc).toHaveBeenCalledTimes(4);
  });

  it('only accepts settlement results for this deployment and ID', async () => {
    const record = { chainId: cfg.chainId, realm: cfg.realmPath, id: '2', settlement: { height: 15, fate: 'claimed' } };
    vi.stubGlobal('fetch', async () => Response.json(record));
    expect(await settlement(cfg, 2, signal)).toBe('claimed');
    await expect(settlement(cfg, 3, signal)).rejects.toThrow();
    await expect(settlement({ ...cfg, chainId: 'other' }, 2, signal)).rejects.toThrow();
    await expect(settlement({ ...cfg, realmPath: 'other' }, 2, signal)).rejects.toThrow();
  });
});
