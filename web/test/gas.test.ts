import { describe, expect, it } from 'vitest';
import { CLAIM_LINK_GAS_ESTIMATE, fallbackGasFee, gasFeeFromPrice, gasFeeOk, gasWantedFor, linkRelayFee, MAX_GAS_FEE, MAX_GAS_PRICE_UGNOT_PER_1000, maxFeeForGas, RELAY_FEE_CAP } from '../src/lib/gas';

describe('gas fee from auth/gasprice', () => {
  it('computes ceil(gasWanted × price / gas) from the real response format', () => {
    // Real local gnodev response (base64-decoded): {"gas": "1000", "price": "1ugnot"}
    const local = '{\n  "gas": "1000",\n  "price": "1ugnot"\n}';
    expect(gasFeeFromPrice(60_000_000, local)).toBe(60_000n);
    expect(gasFeeFromPrice(25_000_000, local)).toBe(25_000n);
    expect(gasFeeFromPrice(1_500, local)).toBe(2n); // rounds up
    expect(gasFeeFromPrice(60_000_000, '{"gas":1000,"price":"3ugnot"}')).toBe(180_000n);
    expect(gasFeeFromPrice(60_000_000, '{"gas":"10","price":"1ugnot"}')).toBe(6_000_000n);
  });
  it('returns null for anything it does not understand', () => {
    expect(gasFeeFromPrice(60_000_000, '')).toBeNull();
    expect(gasFeeFromPrice(60_000_000, 'null')).toBeNull();
    expect(gasFeeFromPrice(60_000_000, '{"gas":"0","price":"1ugnot"}')).toBeNull();
    expect(gasFeeFromPrice(60_000_000, '{"gas":"1000","price":"1foo"}')).toBeNull();
    expect(gasFeeFromPrice(60_000_000, '{"gas":"-5","price":"1ugnot"}')).toBeNull();
  });
});

describe('per-call gas and the fee ceiling', () => {
  const cfg = { gasWanted: 60_000_000, gasFeeUgnot: 60_000 };
  it('attaches only what each realm call needs', () => {
    expect(gasWantedFor(cfg, 'CreateLink')).toBe(25_000_000);
    expect(gasWantedFor(cfg, 'Pay')).toBe(25_000_000);
    expect(gasWantedFor(cfg, 'Cancel')).toBe(25_000_000);
    expect(gasWantedFor(cfg, 'Rebind')).toBe(25_000_000);
    expect(gasWantedFor(cfg, 'ClaimLink')).toBe(30_000_000);
    expect(gasWantedFor(cfg, 'SendToHandle')).toBe(40_000_000);
    expect(gasWantedFor(cfg, 'Refund')).toBe(60_000_000); // anything else: the config value
  });
  it('scales the fallback fee to the call', () => {
    expect(fallbackGasFee(cfg, 25_000_000)).toBe(25_000n);
    expect(fallbackGasFee(cfg, 40_000_000)).toBe(40_000n);
    expect(fallbackGasFee({ gasWanted: 3, gasFeeUgnot: 1 }, 1)).toBe(1n); // rounds up
  });
  it('refuses fees above 1 GNOT (hostile RPC / gas price)', () => {
    expect(MAX_GAS_FEE).toBe(1_000_000n);
    const big = 1_000_000_000; // a gas amount whose per-gas cap (15 GNOT) is above the total cap
    expect(gasFeeOk(25_000n, 25_000_000)).toBe(true);
    expect(gasFeeOk(1_000_000n, big)).toBe(true);
    expect(gasFeeOk(1_000_001n, big)).toBe(false);
    expect(gasFeeOk(0n, 25_000_000)).toBe(false);
    // A gas price of 1000 ugnot per 1000 gas would make CreateLink cost 25 GNOT.
    expect(gasFeeOk(gasFeeFromPrice(25_000_000, '{"gas":"1000","price":"1000ugnot"}')!, 25_000_000)).toBe(false);
  });
  it('refuses gas prices above 15 ugnot per 1000 gas, like the server', () => {
    expect(MAX_GAS_PRICE_UGNOT_PER_1000).toBe(15n);
    expect(maxFeeForGas(25_000_000)).toBe(375_000n);
    expect(maxFeeForGas(40_000_000)).toBe(600_000n);
    expect(maxFeeForGas(1_500)).toBe(23n);
    expect(maxFeeForGas(1)).toBe(1n); // rounds up, like the fee
    expect(maxFeeForGas(0)).toBe(0n);
    const fee = (gasWanted: number, price: string) => gasFeeFromPrice(gasWanted, `{"gas":"1000","price":"${price}"}`)!;
    for (const func of ['CreateLink', 'ClaimLink', 'SendToHandle', 'Refund']) {
      const gw = gasWantedFor(cfg, func);
      expect(gasFeeOk(fee(gw, '1ugnot'), gw)).toBe(true);
      expect(gasFeeOk(fee(gw, '15ugnot'), gw)).toBe(true); // exactly the cap
      expect(gasFeeOk(fee(gw, '16ugnot'), gw)).toBe(false); // still under 1 GNOT in total, but too pricey per gas
      expect(fee(gw, '16ugnot') < MAX_GAS_FEE).toBe(true);
    }
    // Fractional prices: 31 ugnot per 2000 gas exceeds the ceiling while 29 stays below.
    expect(gasFeeOk(gasFeeFromPrice(40_000_000, '{"gas":"2000","price":"31ugnot"}')!, 40_000_000)).toBe(false);
    expect(gasFeeOk(gasFeeFromPrice(40_000_000, '{"gas":"2000","price":"29ugnot"}')!, 40_000_000)).toBe(true);
    // The fallback fee is checked the same way.
    expect(gasFeeOk(fallbackGasFee({ gasWanted: 60_000_000, gasFeeUgnot: 960_000 }, 25_000_000), 25_000_000)).toBe(false);
  });
});

describe('link relay fee follows the gas price', () => {
  const price = (n: number) => JSON.stringify({ gas: '1000', price: `${n}ugnot` });
  it('stays at the realm minimum at the normal price or when unknown', () => {
    expect(linkRelayFee(30_000n, price(1))).toBe(30_000n); // 12.5M gas → 12_500 × 1.5 = 18_750 < 30_000
    expect(linkRelayFee(30_000n, null)).toBe(30_000n);
    expect(linkRelayFee(30_000n, 'garbage')).toBe(30_000n);
  });
  it('is 1.5 × the estimated ClaimLink cost when that is higher (rounded up)', () => {
    expect(CLAIM_LINK_GAS_ESTIMATE).toBe(12_500_000);
    expect(linkRelayFee(30_000n, price(5))).toBe(93_750n);
    expect(linkRelayFee(30_000n, price(10))).toBe(187_500n);
    expect(linkRelayFee(30_000n, price(15))).toBe(281_250n);
    // ceil(12.5M / 7000) = 1_786; × 1.5 = 2_679 (rounded up)
    expect(linkRelayFee(1n, JSON.stringify({ gas: '7000', price: '1ugnot' }))).toBe(2_679n);
  });
  it('never exceeds the realm 1 GNOT cap', () => {
    expect(linkRelayFee(30_000n, price(1000))).toBe(RELAY_FEE_CAP);
  });
});

describe('self-submit at a spiked gas price', () => {
  it('a ClaimLink fee at 50 ugnot/1000 gas is refused (the claim page shows no button then)', () => {
    const fee = gasFeeFromPrice(gasWantedFor({ gasWanted: 1 }, 'ClaimLink'), JSON.stringify({ gas: '1000', price: '50ugnot' }))!;
    expect(fee).toBe(1_500_000n);
    expect(gasFeeOk(fee, gasWantedFor({ gasWanted: 1 }, 'ClaimLink'))).toBe(false);
  });
});
