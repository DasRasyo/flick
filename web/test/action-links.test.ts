import { describe, expect, it } from 'vitest';
import { actionPath, resolveRoute } from '../src/lib/action-links';
import { claimUrl, pastedClaimPath } from '../src/lib/linkkey';
import { payLink } from '../src/pages/request';

const site = 'https://flick.conqueror.dev';
const onyx = 'https://flick-onyx.conqueror.dev';
const fragment = { id: 7, seedHex: '01'.repeat(32) };
const hash = '#7.' + fragment.seedHex;
const main = 'gnoland-1';
const test = 'onyx-1';

describe('host migration', () => {
  it.each([
    ['/c' + hash, '/c' + hash],
    ['/pay/?amount=5&note=food%20%26%20tea&ref=ABC', '/pay?amount=5&note=food%20%26%20tea&ref=ABC'],
    ['/pay?network=mainnet&to=x', '/pay?network=mainnet&to=x'],
    ['/confirm#i=abc', '/confirm#i=abc'],
    ['/link#t=abc&p=telegram', '/link#t=abc&p=telegram'],
    ['/link#rebind=discord%3A222', '/link#rebind=discord%3A222'],
    ['/confirm?i=abc', '/confirm#i=abc'],
    ['/link?t=abc&p=discord', '/link#t=abc&p=discord'],
    ['/link?t=old#t=new', '/link#t=new'],
  ])('keeps a legacy %s on the dedicated testnet host', (source, destination) => {
    const url = new URL(site + source);
    expect(resolveRoute(url, main)).toEqual({ redirect: onyx + destination });
    const path = new URL(onyx + destination).pathname;
    expect(resolveRoute(url, test)).toEqual({ path });
    expect(resolveRoute(new URL(onyx + destination), test)).toEqual({ path });
  });

  it.each(['/c', '/pay', '/confirm', '/link'] as const)('keeps %s disjoint', action => {
    expect(actionPath(main, action)).toEqual('/mainnet' + action);
    const url = new URL(site + '/mainnet' + action + '/');
    expect(resolveRoute(url, main)).toEqual({ path: action });
    expect(resolveRoute(url, test)).not.toEqual({ path: action });
    expect(resolveRoute(new URL(site + action), 'dev')).toEqual({ path: action });
    expect(resolveRoute(new URL('https://other.example' + action), main)).toEqual({ path: '' });
  });

  it.each(['/', '/mine', '/send', '/request', '/paying', '/mainnet/mainnet/c'])('leaves %s alone', path => {
    expect(resolveRoute(new URL(site + path), main)).toEqual({ path });
  });

  it('generates network-specific web links', () => {
    const request = { to: 'alice', amount: 1_000_000n, ref: 'aB', note: 'A & B' };
    expect(payLink(site, request, main)).toBe(site + '/mainnet/pay?to=alice&amount=1&ref=aB&note=A+%26+B');
    expect(claimUrl(site, fragment, main)).toBe(site + '/mainnet/c' + hash);
    expect(claimUrl(onyx, fragment, test)).toBe(onyx + '/c' + hash);
  });

  it('preserves the network on paste and refuses ambiguous mainnet fragments', () => {
    const oldPath = '/c' + hash;
    const mainPath = '/mainnet' + oldPath;
    expect(pastedClaimPath(site + mainPath + ' (expires tomorrow)', site, main)).toBe(mainPath);
    expect(pastedClaimPath(site + oldPath, site, main)).toBe(oldPath);
    expect(pastedClaimPath(onyx + oldPath, site, main)).toBe(oldPath);
    expect(pastedClaimPath(site + oldPath, onyx, test)).toBe(oldPath);
    expect(pastedClaimPath(site + mainPath, onyx, test)).toBeNull();
    expect(pastedClaimPath('https://other.example' + oldPath, site, main)).toBeNull();
    expect(pastedClaimPath(hash, site, main)).toBeNull();
    expect(pastedClaimPath(hash, onyx, test)).toBe(oldPath);
  });
});
