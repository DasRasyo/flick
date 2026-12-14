import { cfg } from '../env';

export type PreviewCall = {
  func: 'CreateLink' | 'SendToHandle' | 'Pay' | 'PayIfUnchanged' | 'Cancel';
  args: string[];
  send: bigint;
};
export type Estimate = { fee: bigint; deposit: bigint; refund: bigint };

export async function estimateCosts(body: string, signal: AbortSignal): Promise<Estimate> {
  const c = cfg();
  const res = await fetch(c.serverUrl + '/api/estimate', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]), credentials: 'omit', referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw Error();
  const value = await res.json();
  if (value?.chainId !== c.chainId || value.realm !== c.realmPath) throw Error();
  const amount = (v: unknown) => {
    if (typeof v !== 'string' || !/^\d{1,19}$/.test(v)) throw Error();
    return BigInt(v);
  };
  const fee = amount(value.fee);
  if (fee <= 0n) throw Error();
  return { fee, deposit: amount(value.deposit), refund: amount(value.refund) };
}

export function increased(old: Estimate, next: Estimate): boolean {
  return next.fee + next.deposit > old.fee + old.deposit || next.refund < old.refund;
}
