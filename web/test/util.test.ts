import { describe, expect, it } from 'vitest';
import { parseConfig, gnowebRealmUrl, explorerTxLink, telegramGroupUrl } from '../src/lib/config';
import { byteLength, isHandle, isIntentId, isRef, memoOk, memoProblem, randomRef, sleepUnlessAborted, watchUntilGone } from '../src/lib/util';

describe('memo validation (mirrors the realm)', () => {
  it('accepts accented letters and emoji', () => {
    expect(memoOk('Thanks for the café tip! 🎉')).toBe(true);
    expect(memoOk('x'.repeat(140))).toBe(true);
  });
  it('rejects incomplete characters while keeping intact emoji at the byte limit', () => {
    expect(memoProblem('a\ud800b')).toBe('encoding');
    expect(memoProblem('\udfff')).toBe('encoding');
    expect(memoOk('🌍'.repeat(35))).toBe(true);
    expect(memoProblem('🌍'.repeat(36))).toBe('long');
  });
  it('rejects long, control and invisible/bidi characters', () => {
    expect(memoProblem('x'.repeat(141))).toBe('long');
    expect(memoProblem('é'.repeat(71))).toBe('long'); // 142 bytes
    expect(memoProblem('a\nb')).toBe('control');
    expect(memoProblem('a\u0085b')).toBe('control'); // C1
    expect(memoProblem('a​b')).toBe('invisible');
    expect(memoProblem('pay ‮evil')).toBe('invisible');
    expect(memoProblem('⁦x⁩')).toBe('invisible');
    expect(memoProblem('﻿hi')).toBe('invisible');
    expect(byteLength('é')).toBe(2);
  });
  it('allows the zero-width joiner used by emoji, rejects other zero-width characters', () => {
    expect(memoOk('👩‍💻 👨‍👩‍👧 🏳️‍🌈 ❤️‍🔥')).toBe(true);
    expect(memoProblem('a\u200cb')).toBe('invisible');
    expect(memoProblem('a\u200eb')).toBe('invisible');
    expect(memoProblem('a\u200fb')).toBe('invisible');
    expect(memoProblem('a\u200bb')).toBe('invisible');
  });
});

describe('identifiers', () => {
  it('validates refs, intent ids and handles', () => {
    expect(isRef('abcDEF123_-')).toBe(true);
    expect(isRef('')).toBe(false);
    expect(isRef('a b')).toBe(false);
    expect(isRef('x'.repeat(65))).toBe(false);
    expect(isIntentId('0123456789abcdef0123456789abcdef')).toBe(true);
    expect(isIntentId('0123456789ABCDEF0123456789abcdef')).toBe(false);
    expect(isHandle('discord:123')).toBe(true);
    expect(isHandle('telegram:0123')).toBe(false);
    expect(isHandle('slack:1')).toBe(false);
  });
  it('makes random 12-char refs', () => {
    const a = randomRef(12);
    expect(a).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(isRef(a)).toBe(true);
    expect(randomRef(12)).not.toBe(a);
  });
});

describe('config', () => {
  const base = {
    network: 'dev',
    chainId: 'dev',
    rpcUrl: 'http://127.0.0.1:26657/',
    realmPath: 'gno.land/r/test/flick',
    serverUrl: 'http://127.0.0.1:8787',
    gnowebUrl: 'http://127.0.0.1:8888',
  };
  it('parses and fills defaults', () => {
    const c = parseConfig(base);
    expect(c.rpcUrl).toBe('http://127.0.0.1:26657');
    expect(c.gasWanted).toBe(60_000_000);
    expect(c.gasFeeUgnot).toBe(60_000);
    expect(c.discordInviteUrl).toBe('');
    expect(c.telegramBotUrl).toBe('');
    expect(telegramGroupUrl(c)).toBeNull();
    expect(c.rpcProxy).toBe(false);
    expect(gnowebRealmUrl(c)).toBe('http://127.0.0.1:8888/r/test/flick');
    expect(gnowebRealmUrl(c, 'e/7')).toBe('http://127.0.0.1:8888/r/test/flick:e/7');
    expect(explorerTxLink(c, 'abc')).toBeNull();
  });
  it('rejects bad values', () => {
    expect(() => parseConfig({ ...base, network: 'x' })).toThrow();
    expect(() => parseConfig({ ...base, rpcUrl: 'javascript:alert(1)' })).toThrow();
    expect(() => parseConfig({ ...base, realmPath: 'gno.land/p/x' })).toThrow();
    expect(() => parseConfig({ ...base, gasWanted: -1 })).toThrow();
    expect(() => parseConfig({ ...base, explorerTxUrl: 'https://x/tx' })).toThrow();
    expect(() => parseConfig({ ...base, discordInviteUrl: 'http://discord.example/x' })).toThrow();
    expect(() => parseConfig({ ...base, telegramBotUrl: 'javascript:alert(1)' })).toThrow();
    expect(() => parseConfig({ ...base, telegramBotUrl: 'not a url' })).toThrow();
  });
  it('builds community links', () => {
    const c = parseConfig({ ...base, discordInviteUrl: 'https://discord.com/oauth2/authorize?client_id=1', telegramBotUrl: 'https://t.me/FlickBot' });
    expect(c.discordInviteUrl).toBe('https://discord.com/oauth2/authorize?client_id=1');
    expect(telegramGroupUrl(c)).toBe('https://t.me/FlickBot?startgroup=flick');
  });
  it('builds explorer links', () => {
    const c = parseConfig({ ...base, explorerTxUrl: 'https://scan.example/tx?h={hash}' });
    expect(explorerTxLink(c, 'a+b/=')).toBe('https://scan.example/tx?h=a%2Bb%2F%3D');
  });
});

describe('watchUntilGone (claim page after an unclear relay answer)', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, wait: async (ms: number) => { t += ms; } };
  };
  it('"gone" as soon as a check says so', async () => {
    const c = clock();
    let n = 0;
    expect(await watchUntilGone(async () => ++n === 3, { windowMs: 90_000, everyMs: 5_000, ...c })).toBe('gone');
    expect(n).toBe(3);
    expect(c.now()).toBe(15_000);
  });
  it('reports an unknown outcome if no check succeeded', async () => {
    const c = clock();
    let n = 0;
    const r = await watchUntilGone(async () => {
      n++;
      if (n % 2) throw new Error('rpc down');
      return null;
    }, { windowMs: 90_000, everyMs: 5_000, ...c });
    expect(r).toBe('unknown');
    expect(n).toBe(18);
    expect(c.now()).toBe(90_000);
  });
  it('needs a current observation before allowing a second attempt', async () => {
    const results = [false, null];
    const check = () => Promise.resolve(results.shift() ?? null);
    expect(await watchUntilGone(check, { windowMs: 200, everyMs: 100, ...clock() })).toBe('unknown');
    results.push(null, false);
    expect(await watchUntilGone(check, { windowMs: 200, everyMs: 100, ...clock() })).toBe('waiting');
  });
  it('"aborted" when the page is left', async () => {
    const c = clock();
    const ctl = new AbortController();
    let n = 0;
    const r = await watchUntilGone(async () => {
      if (++n === 2) ctl.abort();
      return false;
    }, { windowMs: 90_000, everyMs: 5_000, signal: ctl.signal, ...c });
    expect(r).toBe('aborted');
    expect(n).toBe(2);
  });
  it('"aborted" at once when the page is left mid-wait (real timers; no 5 s tail)', async () => {
    const ctl = new AbortController();
    let n = 0;
    const t0 = Date.now();
    const p = watchUntilGone(async () => { n++; return false; }, { windowMs: 60_000, everyMs: 5_000, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 20);
    expect(await p).toBe('aborted');
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(n).toBe(0);
  });
  it('"aborted" without any check when already aborted', async () => {
    const ctl = new AbortController();
    ctl.abort();
    let n = 0;
    expect(await watchUntilGone(async () => { n++; return true; }, { windowMs: 60_000, everyMs: 5_000, signal: ctl.signal })).toBe('aborted');
    expect(n).toBe(0);
  });
  it('sleepUnlessAborted removes its abort listener once the timer fired', async () => {
    const ctl = new AbortController();
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const sig = ctl.signal;
    const add = sig.addEventListener.bind(sig);
    const rem = sig.removeEventListener.bind(sig);
    sig.addEventListener = ((t: string, l: EventListener, o?: AddEventListenerOptions) => { added.push(l); add(t, l, o); }) as typeof sig.addEventListener;
    sig.removeEventListener = ((t: string, l: EventListener) => { removed.push(l); rem(t, l); }) as typeof sig.removeEventListener;
    await sleepUnlessAborted(5, sig);
    expect(added).toHaveLength(1);
    expect(removed).toEqual(added);
  });
});
