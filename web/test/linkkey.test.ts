import { describe, expect, it } from 'vitest';
import {
  claimMessage,
  claimUrl,
  formatFragment,
  generateLinkKey,
  parseFragment,
  pubKeyFromSeed,
  signClaim,
  verifyClaim,
} from '../src/lib/linkkey';

const SEED = '01'.repeat(32);
const TO = 'g1z2plytve3346nrmxpp3sstwy3a64zqfgm3sjsg';
// Computed independently with the Go tool (flick/tools/devsign, crypto/ed25519).
const PUB = '8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c';
const SIG =
  '10ad9f556f2b44ff700c62c9be926c31f2c89e0341ece37c59db102fba6f75491b318a4d9f234d256694b45e2bfa46db0f8855e64dd9e002a7be13040a502c0b';

describe('link fragment', () => {
  it('formats and parses', () => {
    const f = { id: 42, seedHex: SEED };
    expect(formatFragment(f)).toBe(`42.${SEED}`);
    expect(parseFragment(`#42.${SEED}`)).toEqual(f);
    expect(parseFragment(`42.${SEED}`)).toEqual(f);
    expect(parseFragment(`#42.${SEED.toUpperCase()}`)).toEqual(f);
    // A complete secret followed by junk copied along with the link: the junk is ignored.
    for (const tail of ['.', '%20', ' (expires in 7 days)', ')', '&utm=1', '#x', ' expires 7 Dec', '\n']) {
      expect(parseFragment(`#42.${SEED}${tail}`), tail).toEqual(f);
    }
    // Whitespace inside the link (a chat app's line break) is still tolerated.
    expect(parseFragment(`#42.${SEED.slice(0, 30)}\n${SEED.slice(30)}`)).toEqual(f);
    expect(claimUrl('https://flick.example', f, 'onyx-1')).toBe(`https://flick.example/c#42.${SEED}`);
  });

  it('reads every positive safe ID accepted by the formatter up to the boundary', () => {
    for (const id of [1_000_000_000_000_000, Number.MAX_SAFE_INTEGER]) {
      const f = { id, seedHex: SEED };
      expect(parseFragment(formatFragment(f))).toEqual(f);
      expect(parseFragment(formatFragment(f) + ')')).toEqual(f);
    }
  });

  it('rejects malformed fragments', () => {
    for (const bad of ['', '#', '#42', `#0.${SEED}`, `#042.${SEED}`, `#-1.${SEED}`, `#42.${SEED.slice(2)}`, `#42.${SEED}00`,
      `#42.${'zz'.repeat(32)}`, `#9007199254740992.${SEED}`, `#4 2.${SEED}0`, `#42.${SEED.slice(1)}`, `#42.${SEED.slice(0, 63)}.`]) {
      expect(parseFragment(bad), bad).toBeNull();
    }
    expect(() => formatFragment({ id: 0, seedHex: SEED })).toThrow();
    expect(() => formatFragment({ id: 1, seedHex: 'ab' })).toThrow();
  });
});

describe('claim message and signature', () => {
  const msg = claimMessage({ chainId: 'dev', realmPath: 'gno.land/r/test/flick', id: 7, pubKeyHex: PUB, to: TO });

  it('builds the exact message format', () => {
    expect(msg).toBe(`flick-claim:dev:gno.land/r/test/flick:7:${PUB}:${TO}`);
  });

  it('derives the known public key', () => {
    expect(pubKeyFromSeed(SEED)).toBe(PUB);
  });

  it('matches the known signature vector and verifies', () => {
    const sig = signClaim(SEED, msg);
    expect(sig).toBe(SIG);
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyClaim(PUB, msg, sig)).toBe(true);
  });

  it('does not verify for another id, recipient or chain', () => {
    const sig = signClaim(SEED, msg);
    expect(verifyClaim(PUB, msg.replace(':7:', ':8:'), sig)).toBe(false);
    expect(verifyClaim(PUB, msg.replace(':dev:', ':gnoland-1:'), sig)).toBe(false);
    expect(verifyClaim(PUB, msg.replace(TO, 'g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5'), sig)).toBe(false);
  });

  it('generates fresh keys', () => {
    const a = generateLinkKey();
    const b = generateLinkKey();
    expect(a.seedHex).toMatch(/^[0-9a-f]{64}$/);
    expect(a.pubKeyHex).toBe(pubKeyFromSeed(a.seedHex));
    expect(a.seedHex).not.toBe(b.seedHex);
  });
});

describe('parseFragment: a short secret never borrows from following text', () => {
  const h63 = 'a'.repeat(63);
  it('refuses a 63-hex secret followed by words', () => {
    expect(parseFragment(`#42.${h63} expires in 7 days`)).toBeNull();
    expect(parseFragment(`#42.${h63}\nend`)).toBeNull();
  });
  it('still accepts a full secret split by a line break, or followed by text', () => {
    const h64 = 'b'.repeat(64);
    expect(parseFragment(`#42.${h64.slice(0, 30)}\n${h64.slice(30)}`)?.seedHex).toBe(h64);
    expect(parseFragment(`#42.${h64} (expires in 7 days)`)?.seedHex).toBe(h64);
  });
});

