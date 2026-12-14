import type { FlickConfig } from './config';
import { getTx } from './rpc';
import { matchesEvent } from './txresult';
import { sleepUnlessAborted } from './util';

export type Fate = 'cancelled' | 'claimed' | 'refunded';

export async function settlement(c: FlickConfig, id: number, signal: AbortSignal): Promise<Fate | null> {
  const res = await fetch(c.serverUrl + '/api/settlement/' + id, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), credentials: 'omit', referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw Error();
  const result = await res.json();
  if (result?.id !== String(id) || result.chainId !== c.chainId || result.realm !== c.realmPath) throw Error();
  const entry = result.settlement;
  if (entry === null) return null;
  if (!Number.isSafeInteger(entry?.height) || entry.height < 1 || !['claimed', 'cancelled', 'refunded'].includes(entry.fate)) throw Error();
  return entry.fate;
}

// A missing row alone is never a successful cancellation. Only poll read APIs.
export async function checkCancellation(c: FlickConfig, tx: { hash: string; deliverTx?: unknown },
  id: number, sender: string, signal: AbortSignal, refresh: () => Promise<void>) {
  const matches = (result: unknown) => matchesEvent(result, c.realmPath, 'Cancelled', { id: String(id), sender });
  if (matches(tx.deliverTx)) return 'confirmed';
  for (const delay of [0, 700, 1500, 3000]) {
    if (delay) await sleepUnlessAborted(delay, signal);
    if (signal.aborted) break;
    const receipt = tx.hash ? getTx(c, tx.hash, true).catch(() => null) : null;
    const [result] = await Promise.all([receipt, refresh()]);
    if (signal.aborted) break;
    if (result && matches(result.tx_result)) return 'confirmed';
    if (result?.tx_result?.ResponseBase?.Error) return 'failed';
    if (!tx.hash) break;
  }
  return 'unknown';
}
