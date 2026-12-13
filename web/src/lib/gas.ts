// Gas fee from the chain's minimum gas price (abci_query "auth/gasprice").
// The response is JSON like {"gas":"1000","price":"1ugnot"}: `price` ugnot per `gas` units.

import type { FlickConfig } from './config';
import { abciQuery } from './rpc';

/**
 * Max fee for `gasWanted` at the chain's gas price: ceil(gasWanted × amount / gas).
 * Returns null if the response is not understood (callers fall back to the config default).
 */
export function gasFeeFromPrice(gasWanted: number, priceJson: string): bigint | null {
  let r: unknown;
  try {
    r = JSON.parse(priceJson);
  } catch {
    return null;
  }
  if (!r || typeof r !== 'object') return null;
  const o = r as { gas?: unknown; price?: unknown };
  const gasStr = typeof o.gas === 'number' ? String(o.gas) : o.gas;
  if (typeof gasStr !== 'string' || !/^\d{1,18}$/.test(gasStr)) return null;
  if (typeof o.price !== 'string') return null;
  const m = /^(\d{1,18})ugnot$/.exec(o.price.trim());
  if (!m || !m[1]) return null;
  const gas = BigInt(gasStr);
  const amount = BigInt(m[1]);
  if (gas <= 0n || !Number.isSafeInteger(gasWanted) || gasWanted <= 0) return null;
  const num = BigInt(gasWanted) * amount;
  const fee = (num + gas - 1n) / gas;
  return fee > 0n ? fee : 1n;
}

/**
 * Gas wanted per realm function. tm2 deducts the whole attached fee (not just
 * the gas used), so each call attaches only what it needs: the realm's worst
 * cases measured on gnodev are 10-16M (SendToHandle ~16M with 40 waiting), see
 * docs/api.md. Other functions use `cfg.gasWanted`.
 */
export const GAS_WANTED: Readonly<Record<string, number>> = {
  CreateLink: 25_000_000,
  Pay: 25_000_000,
  PayIfUnchanged: 25_000_000,
  Cancel: 25_000_000,
  Rebind: 25_000_000,
  ClaimLink: 30_000_000,
  SendToHandle: 40_000_000,
};

export function gasWantedFor(cfg: Pick<FlickConfig, 'gasWanted'>, func: string): number {
  return GAS_WANTED[func] ?? cfg.gasWanted;
}

/**
 * The most a single Flick transaction may cost in network fees. A larger fee
 * means the chain's gas price (or the RPC/proxy that reported it) is wrong or
 * hostile: refuse rather than drain the user's wallet.
 */
export const MAX_GAS_FEE = 1_000_000n; // 1 GNOT

/**
 * Fixed ceiling in ugnot per 1000 gas. Matches the server default.
 */
export const MAX_GAS_PRICE_UGNOT_PER_1000 = 15n;

/** The most `gasWanted` may cost at MAX_GAS_PRICE_UGNOT_PER_1000 (rounded up, like the fee itself). */
export function maxFeeForGas(gasWanted: number): bigint {
  if (!Number.isSafeInteger(gasWanted) || gasWanted <= 0) return 0n;
  return (BigInt(gasWanted) * MAX_GAS_PRICE_UGNOT_PER_1000 + 999n) / 1000n;
}

/** Fallback when the gas price cannot be read: `gasFeeUgnot` is the fee for `cfg.gasWanted`, scaled. */
export function fallbackGasFee(cfg: Pick<FlickConfig, 'gasWanted' | 'gasFeeUgnot'>, gasWanted: number): bigint {
  const num = BigInt(cfg.gasFeeUgnot) * BigInt(gasWanted);
  const den = BigInt(cfg.gasWanted);
  return (num + den - 1n) / den;
}

let cached: { at: number; price: string; key: string } | null = null;
const TTL_MS = 60_000;

/**
 * The chain's gas price JSON (abci_query "auth/gasprice"), cached for a minute,
 * or null when it can't be read or isn't understood.
 */
export async function currentGasPrice(cfg: FlickConfig): Promise<string | null> {
  const key = cfg.rpcUrl;
  if (cached && cached.key === key && Date.now() - cached.at < TTL_MS) return cached.price;
  let price: string;
  try {
    price = await abciQuery(cfg, 'auth/gasprice', '');
  } catch {
    return null;
  }
  if (gasFeeFromPrice(1, price) === null) return null;
  cached = { at: Date.now(), price, key };
  return price;
}

/**
 * The gas fee to attach to a call of `func`: from the chain's gas price, else
 * the configured fallback. It may exceed the caps; `Wallet.call` refuses to
 * sign such a transaction (see `gasFeeOk`).
 */
export async function currentGasFee(cfg: FlickConfig, func: string): Promise<bigint> {
  const gasWanted = gasWantedFor(cfg, func);
  const price = await currentGasPrice(cfg);
  const fee = price === null ? null : gasFeeFromPrice(gasWanted, price);
  return fee ?? fallbackGasFee(cfg, gasWanted);
}

/** Gas a relayed ClaimLink uses (measured on gnodev: 12.09-12.19M). */
export const CLAIM_LINK_GAS_ESTIMATE = 12_500_000;
/** The realm's upper bound for a relay fee (capMinFee, 1 GNOT). */
export const RELAY_FEE_CAP = 1_000_000n;

/**
 * Relay fee for a new link: the realm's minimum, raised to 1.5 × the estimated
 * ClaimLink gas cost at the chain's current gas price (rounded up) so a relay
 * can still submit the claim when gas is above normal. Never above the
 * realm's 1 GNOT cap (nor below `minFee`). Unknown price: `minFee`.
 */
export function linkRelayFee(minFee: bigint, priceJson: string | null): bigint {
  const cost = priceJson === null ? null : gasFeeFromPrice(CLAIM_LINK_GAS_ESTIMATE, priceJson);
  if (cost === null) return minFee;
  let fee = (cost * 3n + 1n) / 2n;
  if (fee > RELAY_FEE_CAP) fee = RELAY_FEE_CAP;
  return fee > minFee ? fee : minFee;
}

/**
 * True when the fee is acceptable to attach for `gasWanted`: at most
 * MAX_GAS_FEE in total and at most MAX_GAS_PRICE_UGNOT_PER_1000 per 1000 gas.
 */
export function gasFeeOk(fee: bigint, gasWanted: number): boolean {
  return fee > 0n && fee <= MAX_GAS_FEE && fee <= maxFeeForGas(gasWanted);
}

/** Test hook. */
export function resetGasCache(): void {
  cached = null;
}
