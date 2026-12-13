import { describe, expect, it } from 'vitest';
import { isAddress, normalizeAddress, shortAddress } from '../src/lib/bech32';

const GOOD = 'g1z2plytve3346nrmxpp3sstwy3a64zqfgm3sjsg';

describe('g1 address validation', () => {
  it('accepts valid addresses', () => {
    expect(isAddress(GOOD)).toBe(true);
    expect(isAddress('g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5')).toBe(true);
    expect(isAddress('g1q9t0mfd326xjwvwky6gu4u7vp23mswm6nnmjpd')).toBe(true);
  });

  it('normalizes whitespace and all-uppercase', () => {
    expect(normalizeAddress(`  ${GOOD}\n`)).toBe(GOOD);
    expect(normalizeAddress(GOOD.toUpperCase())).toBe(GOOD);
  });

  it('rejects bad checksums, prefixes, lengths and mixed case', () => {
    expect(isAddress(GOOD.slice(0, -1) + 'h')).toBe(false); // checksum
    expect(isAddress(GOOD.slice(0, 10) + 'Z' + GOOD.slice(11))).toBe(false); // mixed case
    expect(isAddress('cosmos1z2plytve3346nrmxpp3sstwy3a64zqfg5x6v3d')).toBe(false);
    expect(isAddress('g1')).toBe(false);
    expect(isAddress('')).toBe(false);
    expect(isAddress('g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq')).toBe(false);
    expect(isAddress('gpub1pgfj7ard9eg82cjtv4u4xetrwqer2dntxyfzxz3pq0skzdkmzu0r9h6gny6eg8c9dc303xrrudee6z4he4y7cs5rnjwmyf40yaj')).toBe(false);
  });

  it('shortens for display', () => {
    expect(shortAddress(GOOD)).toBe('g1z2pl…sjsg');
  });
});
