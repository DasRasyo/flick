import { describe, expect, it } from 'vitest';
import { amountChoices, coinsString, formatGnot, formatGnotInput, parseGnot, toUgnot, ugnotFromCoins } from '../src/lib/ugnot';

const ok = (s: string) => {
  const r = parseGnot(s);
  if (!r.ok) throw new Error(`expected ok for ${s}, got ${r.error}`);
  return r.ugnot;
};
const err = (s: string) => {
  const r = parseGnot(s);
  if (r.ok) throw new Error(`expected error for ${s}`);
  return r.error;
};

describe('GNOT parsing', () => {
  it('offers exact readings without relaxing link or amount parsing', () => {
    for (const raw of ['1.000', '1,000 GNOT', ' 01.000 ']) {
      expect(amountChoices(raw)).toEqual([1_000_000n, 1_000_000_000n]);
      expect(err(raw)).toBe('ambiguous');
    }
    expect(amountChoices('2.125')?.map(formatGnotInput)).toEqual(['2.1250', '2125']);
    for (const raw of ['0.125', '1.25', '1.1250', '1.000.000', '1 000', '1,234.50', '-1.000', '1.000abc']) {
      expect(amountChoices(raw)).toBeNull();
    }
  });
  it('parses whole and decimal amounts exactly', () => {
    expect(ok('1')).toBe(1_000_000n);
    expect(ok('1.5')).toBe(1_500_000n);
    expect(ok('0.000001')).toBe(1n);
    expect(ok('.25')).toBe(250_000n);
    expect(ok('2,75')).toBe(2_750_000n);
    expect(ok(' 10 ')).toBe(10_000_000n);
    expect(ok('0,500')).toBe(500_000n);
    expect(ok('3 GNOT')).toBe(3_000_000n);
    expect(ok('1.1250')).toBe(1_125_000n);
    expect(ok('1000')).toBe(1_000_000_000n);
    expect(ok('0.1')).toBe(100_000n); // no float error
    expect(ok('123456789.123456')).toBe(123_456_789_123_456n);
  });

  it('rejects bad input', () => {
    expect(err('')).toBe('empty');
    expect(err('-1')).toBe('negative');
    expect(err('0')).toBe('zero');
    expect(err('0.0000001')).toBe('decimals');
    expect(err('1.2.3')).toBe('format');
    expect(err('1e3')).toBe('format');
    expect(err('abc')).toBe('format');
    expect(err('1' + ' '.repeat(40) + 'GNOT')).toBe('format');
    expect(err('.')).toBe('format');
    expect(err('5.')).toBe('format');
    expect(err('1,000.5')).toBe('ambiguous');
    expect(err('+1')).toBe('format');
  });
});

describe('ambiguous thousands separators (same rules as the server parser)', () => {
  it('refuses grouping lookalikes instead of guessing', () => {
    expect(err('1,000')).toBe('ambiguous'); // security finding: was read as 1 GNOT
    expect(err('1.000')).toBe('ambiguous');
    expect(err('12,345')).toBe('ambiguous');
    expect(err('1 000')).toBe('ambiguous');
    expect(err('1.000.000')).toBe('ambiguous');
    expect(err('1.234,5')).toBe('ambiguous');
    expect(err('1,234.5')).toBe('ambiguous');
  });
  it('still accepts unambiguous decimals', () => {
    expect(ok('1,5')).toBe(1_500_000n);
    expect(ok('1,50')).toBe(1_500_000n);
    expect(ok('1,0000')).toBe(1_000_000n);
    expect(ok('0,125')).toBe(125_000n);
    expect(ok('0.125')).toBe(125_000n);
    expect(ok(',125')).toBe(125_000n);
  });
});

describe('GNOT formatting', () => {
  it('uses English decimal and grouping separators', () => {
    expect(formatGnot(1_234_500_000n, { group: true })).toBe('1,234.5');
  });

  it('formats input values that parse back exactly (never ambiguous)', () => {
    expect(formatGnotInput(1_125_000n)).toBe('1.1250');
    expect(formatGnotInput(125_000n)).toBe('0.125');
    expect(formatGnotInput(2_500_000n)).toBe('2.5');
    expect(formatGnotInput(1_234_000_000n)).toBe('1234');
    for (const v of [1n, 125_000n, 1_125_000n, 7_777_777n, 1_234_567_000n, 999_000n]) {
      expect(ok(formatGnotInput(v))).toBe(v);
    }
  });

  it('formats with up to 6 decimals', () => {
    expect(formatGnot(1_000_000n)).toBe('1');
    expect(formatGnot(1_500_000n)).toBe('1.5');
    expect(formatGnot(1n)).toBe('0.000001');
    expect(formatGnot(0n)).toBe('0');
    expect(formatGnot(20_000n)).toBe('0.02');
    expect(formatGnot(1_234_567_890_000n, { group: true })).toBe('1,234,567.89');
    expect(formatGnot(5_000_000n, { minDecimals: 2 })).toBe('5.00');
    expect(formatGnot(-1_500_000n)).toBe('-1.5');
  });

  it('round-trips', () => {
    for (const v of [1n, 999_999n, 1_000_001n, 50_000_000n, 123_456_780n]) {
      expect(ok(formatGnot(v))).toBe(v);
    }
  });
});

describe('ugnot helpers', () => {
  it('converts integers', () => {
    expect(toUgnot(5)).toBe(5n);
    expect(toUgnot('5')).toBe(5n);
    expect(toUgnot('5ugnot')).toBe(5n);
    expect(toUgnot(5n)).toBe(5n);
    expect(() => toUgnot(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    expect(() => toUgnot(1.5)).toThrow();
    expect(() => toUgnot('1.5')).toThrow();
    expect(() => toUgnot(null)).toThrow();
  });

  it('reads coin strings', () => {
    expect(ugnotFromCoins('3618115104ugnot')).toBe(3_618_115_104n);
    expect(ugnotFromCoins('5foo,7ugnot')).toBe(7n);
    expect(ugnotFromCoins('')).toBe(0n);
    expect(ugnotFromCoins(undefined)).toBe(0n);
  });

  it('builds the send field', () => {
    expect(coinsString(1_020_000n)).toBe('1020000ugnot');
    expect(coinsString(0n)).toBe('');
    expect(() => coinsString(-1n)).toThrow();
  });
});
