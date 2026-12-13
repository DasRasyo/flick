import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM build helper (no types)
import { configName, configPath, connectSources, validateConfig } from '../scripts/csp.mjs';
import { parseConfig } from '../src/lib/config';

const read = (f: string) => JSON.parse(readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8'));

describe('per-network config files (FLICK_CONFIG)', () => {
  it('uses public/config.json by default and the FLICK_CONFIG file when set', () => {
    expect(configName({})).toBe('public/config.json');
    expect(configName({ FLICK_CONFIG: 'public/config.onyx.json' })).toBe('public/config.onyx.json');
    expect(configPath({ FLICK_CONFIG: '/abs/x.json' })).toBe('/abs/x.json');
  });

  it('accepts the dev config and refuses unfilled example files', () => {
    expect(() => validateConfig(read('config.json'), 'config.json')).not.toThrow();
    for (const f of ['config.onyx.example.json', 'config.mainnet.example.json']) {
      expect(() => validateConfig(read(f), f), f).toThrow(/placeholder/);
    }
  });

  it('example files are valid once filled in, and the CSP follows them', () => {
    for (const f of ['config.onyx.example.json', 'config.mainnet.example.json']) {
      const filled = JSON.parse(JSON.stringify(read(f)).replace(/<deployer g1 address>/g, 'g1abc').replace(/<(onyx|mainnet) api domain>/g, 'api.flick.example'));
      expect(() => validateConfig(filled, f)).not.toThrow();
      expect(() => parseConfig(filled)).not.toThrow();
      expect(connectSources(filled, '')).toEqual(["'self'", new URL(filled.rpcUrl).origin, 'https://api.flick.example']);
    }
  });

  it('rejects an incorrect network badge or a public build with the local realm', () => {
    const dev = read('config.json');
    for (const [network, chainId] of [['onyx', 'onyx-1'], ['mainnet', 'gnoland-1']]) {
      expect(() => parseConfig({ ...dev, network, chainId })).toThrow(/realmPath/);
      expect(() => parseConfig({ ...dev, network })).toThrow(/chainId/);
      expect(() => parseConfig({ ...dev, chainId })).toThrow(/chainId/);
    }
    expect(() => parseConfig({ ...dev, network: 'mainnet', chainId: 'onyx-1' })).toThrow(/chainId/);
  });

  it('rejects empty realm segments, rounded gas values and string proxy flags', () => {
    const dev = { ...read('config.json'), demoClaim: undefined };
    for (const realmPath of ['gno.land/r/test//flick', 'gno.land/r/test/']) {
      expect(() => parseConfig({ ...dev, realmPath })).toThrow(/realmPath/);
    }
    expect(() => parseConfig({ ...dev, gasFeeUgnot: 2 ** 53 })).toThrow(/gasFeeUgnot/);
    expect(() => parseConfig({ ...dev, rpcProxy: 'true' })).toThrow(/rpcProxy/);
  });

  it('requires https outside dev', () => {
    const c = { ...read('config.mainnet.example.json'), realmPath: 'gno.land/r/g1abc/flick', serverUrl: 'http://api.flick.example' };
    expect(() => validateConfig(c, 'x')).toThrow(/https/);
  });
});


describe('team demo receipts', () => {
  const cfg = read('config.json');
  const demo = cfg.demoClaim;
  it('keeps the local example on its recorded chain and deployment', () => {
    expect(parseConfig(cfg).demoClaim).toEqual(demo);
    expect(parseConfig({...cfg, demoClaim: undefined}).demoClaim).toBeUndefined();
    expect(() => parseConfig({...cfg, network: 'onyx', chainId: 'onyx-1', realmPath:'gno.land/r/g1abc/flick'})).toThrow(/demoClaim/);
    expect(() => parseConfig({...cfg, realmPath:'gno.land/r/demo/flick'})).toThrow(/demoClaim/);
  });
  it('rejects malformed receipts, extra fields and self-claims', () => {
    for (const patch of [{height: 0}, {hash:'bad'}, {amount: '0'}, {to: 'bad'}, {relayer: demo.to}, {url: '/c#example'}, {startBalance:'1'}]) {
      expect(() => parseConfig({...cfg, demoClaim:{...demo, ...patch}})).toThrow(/demoClaim/);
    }
  });
});
