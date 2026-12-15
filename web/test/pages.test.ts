import { describe, expect, it } from 'vitest';
import { chatName, escapeControls, intentClosed, intentHandle, parseConfirmId } from '../src/pages/confirm';
import { backToChatUrl, parseLinkTarget, platformLabel, tokenPlatform } from '../src/pages/link';
import { increased } from '../src/lib/fees';
import { parseLinkResult } from '../src/lib/server';
import { roundedDuration, validUntilText, withLink } from '../src/ui/components';
import { recipientLabel } from '../src/pages/mine';
import { amountToFinish, matchesPayment, isFullyPaid, parsePayParams, remainingAmount } from '../src/pages/pay';
import { payLink, requestPayState, requestShareText } from '../src/pages/request';
import { absolutizeOg } from '../vite.config';

const TO = 'g1z2plytve3346nrmxpp3sstwy3a64zqfgm3sjsg';

describe('request / pay links', () => {
  it('round-trips a request link', () => {
    const link = payLink('https://flick.example', { to: TO, amount: 2_500_000n, ref: 'abcDEF123456', note: 'Pizza & co' }, 'onyx-1');
    expect(link).toBe(`https://flick.example/pay?to=${TO}&amount=2.5&ref=abcDEF123456&note=Pizza+%26+co`);
    const p = parsePayParams(new URL(link).searchParams);
    expect(p).toEqual({ to: TO, amount: 2_500_000n, ref: 'abcDEF123456', note: 'Pizza & co' });
  });

  it('supports "any amount" and ugnot amounts', () => {
    expect(parsePayParams(new URLSearchParams(`to=${TO}&ref=r1`))!.amount).toBeNull();
    expect(parsePayParams(new URLSearchParams(`to=${TO}&ref=r1&amount=1500ugnot`))!.amount).toBe(1500n);
  });

  it('keeps the signed 64-bit coin boundary exact in decimal and raw links', () => {
    const parse = (amount: string) => parsePayParams(new URLSearchParams({ to: TO, ref: 'r', amount }));
    expect(parse('9223372036854.775807')?.amount).toBe(9223372036854775807n);
    expect(parse('9223372036854.775808')).toBeNull();
    expect(parse('9223372036854775808ugnot')).toBeNull();
  });

  it('rejects bad links and drops unsafe notes', () => {
    expect(parsePayParams(new URLSearchParams(`to=g1bad&ref=r1`))).toBeNull();
    expect(parsePayParams(new URLSearchParams(`to=${TO}&ref=bad ref`))).toBeNull();
    expect(parsePayParams(new URLSearchParams(`to=${TO}&ref=r&amount=-1`))).toBeNull();
    expect(parsePayParams(new URLSearchParams(`to=${TO}&ref=r&amount=0`))).toBeNull();
    expect(parsePayParams(new URLSearchParams(`to=${TO}&ref=r&note=%E2%80%AEevil`))!.note).toBe('');
  });

  it('requires one matching payment when the wallet only returns a hash', () => {
    const prior = { total: 12n, count: 2, lastPayer: 'another', lastAt: 5 };
    const next = { total: 20n, count: 3, lastPayer: TO, lastAt: 6 };
    expect(matchesPayment(prior, next, TO, 8n)).toBe(true);
    expect(matchesPayment(prior, null, TO, 8n)).toBe(false);
    expect(matchesPayment(prior, prior, TO, 8n)).toBe(false);
    expect(matchesPayment(prior, next, 'another', 8n)).toBe(false);
    expect(matchesPayment(prior, next, TO, 7n)).toBe(false);
    expect(matchesPayment(prior, { ...next, count: 4 }, TO, 8n)).toBe(false);
  });

  it('counts a request as paid only when the total reaches the amount', () => {
    expect(isFullyPaid(5_000_000n, 1n)).toBe(false);
    expect(isFullyPaid(5_000_000n, 5_000_000n)).toBe(true);
    expect(isFullyPaid(null, 1n)).toBe(true);
    expect(isFullyPaid(null, 0n)).toBe(false);
  });
});

describe('confirm link: the intent id in the fragment', () => {
  const ID = 'ab'.repeat(16);
  it('reads #i= (preferred) and still accepts ?i=', () => {
    expect(parseConfirmId(`#i=${ID}`, '')).toEqual({ id: ID, fromQuery: false });
    expect(parseConfirmId(`#i=${ID.toUpperCase()}`, '')).toEqual({ id: ID, fromQuery: false });
    expect(parseConfirmId('', `?i=${ID}`)).toEqual({ id: ID, fromQuery: true });
    expect(parseConfirmId(`#i=${ID}`, `?i=${'cd'.repeat(16)}`)).toEqual({ id: ID, fromQuery: false });
  });
  it('returns an empty id when there is none', () => {
    expect(parseConfirmId('', '')).toEqual({ id: '', fromQuery: false });
    expect(parseConfirmId('#x=1', '?y=2')).toEqual({ id: '', fromQuery: false });
  });
});

describe('intent handles', () => {
  it('accepts full handles or builds them from the platform', () => {
    expect(intentHandle({ platform: 'discord', recipientHandle: 'discord:42' })).toBe('discord:42');
    expect(intentHandle({ platform: 'Telegram', recipientHandle: '42' })).toBe('telegram:42');
    expect(intentHandle({ platform: 'discord', recipientHandle: '@sam' })).toBeNull();
  });
});

describe('pay: amounts in links and what is left to pay', () => {
  it('writes 3-decimal amounts unambiguously and rejects ambiguous ones', () => {
    const link = payLink('https://flick.example', { to: TO, amount: 1_125_000n, ref: 'r1', note: '' }, 'onyx-1');
    expect(link).toContain('amount=1.1250');
    expect(parsePayParams(new URL(link).searchParams)!.amount).toBe(1_125_000n);
    expect(parsePayParams(new URLSearchParams(`to=${TO}&ref=r&amount=1,000`))).toBeNull();
    expect(parsePayParams(new URLSearchParams(`to=${TO}&ref=r&amount=1.000`))).toBeNull();
  });
  it('computes the remaining amount', () => {
    expect(remainingAmount(2_500_000n, 1_000n)).toBe(2_499_000n);
    expect(remainingAmount(2_500_000n, 0n)).toBeNull();
    expect(remainingAmount(2_500_000n, 2_500_000n)).toBeNull();
    expect(remainingAmount(null, 5n)).toBeNull();
  });
  it('builds share texts with amount and note', () => {
    expect(requestShareText({ amount: 2_500_000n, note: 'Pizza' })).toBe('Could you send me 2.5\u00a0GNOT for “Pizza”?');
    expect(requestShareText({ amount: 2_500_000n, note: '' })).toBe('Could you send me 2.5\u00a0GNOT?');
    expect(requestShareText({ amount: null, note: '' })).toBe('Could you send me some GNOT with Flick?');
  });
});

describe('confirm: names and status', () => {
  it('shows @username only for real usernames, never prefixes display names', () => {
    expect(chatName('sam', 'Sam K.', 'x')).toBe('@sam');
    expect(chatName('@sam', '', 'x')).toBe('@sam');
    // Bidi controls could mirror the amount next to the name: removed.
    expect(chatName('', 'Bob \u202Eevil', 'x')).toBe('Bob evil');
    expect(chatName('', '\u202E\u2066', 'fallback')).toBe('fallback');
    expect(escapeControls('"a\u202Eb"')).toBe('"a\\u202eb"');
    expect(chatName('', 'Sam K.', 'x')).toBe('Sam K.');
    expect(chatName('', '  ', '42')).toBe('42');
  });
  it('treats every status except pending as closed', () => {
    expect(intentClosed('pending')).toBe(false);
    expect(intentClosed('PENDING')).toBe(false);
    expect(intentClosed('')).toBe(false);
    for (const s of ['confirmed', 'mismatch', 'done', 'sent', 'cancelled', 'expired', 'failed', 'whatever']) expect(intentClosed(s), s).toBe(true);
  });
});

describe('mine: recipient labels', () => {
  it('names the platform instead of raw handles', () => {
    expect(recipientLabel('discord:123')).toBe('To a Discord user');
    expect(recipientLabel('telegram:9')).toBe('To a Telegram user');
    expect(recipientLabel('x:9')).toBe('To a X user');
    expect(recipientLabel('weird')).toBe('To a chat user');
  });
});

describe('link: token in the fragment', () => {
  // Same format as server/src/util/bindtoken.ts: base64url("<handle>|<expiry>|<nonce>") "." base64url(mac)
  const tok = (handle: string) => `${Buffer.from(`${handle}|1765500000|${'ab'.repeat(16)}`).toString('base64url')}.${'m'.repeat(43)}`;
  const A = tok('discord:1');
  const B = tok('telegram:2');
  it('reads #t= and the legacy ?t=', () => {
    expect(parseLinkTarget(`#t=${A}`, '')).toEqual({ kind: 'bind', token: A, platform: 'discord' });
    expect(parseLinkTarget('', `?t=${A}`)).toEqual({ kind: 'bind', token: A, platform: 'discord' });
    expect(parseLinkTarget(`#t=${A}`, `?t=${B}`)).toEqual({ kind: 'bind', token: A, platform: 'discord' });
    expect(parseLinkTarget(`#t=${A.replace('.', '%2E')}`, '')).toEqual({ kind: 'bind', token: A, platform: 'discord' });
  });
  it('rejects tokens that do not name a chat account (damaged links), before the form is shown', () => {
    expect(parseLinkTarget('#t=abc', '')).toEqual({ kind: 'bad' });
    expect(parseLinkTarget('#t=abc.DEF-123', '')).toEqual({ kind: 'bad' });
    expect(parseLinkTarget('#t=abc.DEF-123&p=discord', '')).toEqual({ kind: 'bad' });
    expect(parseLinkTarget(`#t=${tok('x:42')}`, '')).toEqual({ kind: 'bad' });
  });
  it('rejects missing or malformed tokens', () => {
    expect(parseLinkTarget('', '')).toEqual({ kind: 'bad' });
    expect(parseLinkTarget('#t=', '')).toEqual({ kind: 'bad' });
    expect(parseLinkTarget('#t=<script>', '')).toEqual({ kind: 'bad' });
    expect(parseLinkTarget('#t=' + 'a'.repeat(2049), '')).toEqual({ kind: 'bad' });
  });
  it('reads the rebind handle', () => {
    expect(parseLinkTarget('#rebind=discord:123', '')).toEqual({ kind: 'rebind', handle: 'discord:123' });
    expect(parseLinkTarget('#rebind=slack:1', '')).toEqual({ kind: 'bad', rebind: true });
  });
});

describe('og URLs', () => {
  const html = '<meta property="og:url" content="/" />\n<meta property="og:image" content="/og.png" />';
  it('makes og:url and og:image absolute when FLICK_PUBLIC_URL is set', () => {
    expect(absolutizeOg(html, 'https://flick.example/')).toBe('<meta property="og:url" content="https://flick.example/" />\n<meta property="og:image" content="https://flick.example/og.png" />');
    expect(absolutizeOg(html, undefined)).toBe(html);
    expect(() => absolutizeOg(html, 'javascript:alert(1)')).toThrow();
  });
});

describe('pay: a remainder below the minimum payment', () => {
  const MIN = 100_000n;
  it('pays the minimum to finish (and says so), otherwise the remainder', () => {
    expect(amountToFinish(1_000_000n, 950_000n, MIN)).toEqual({ amount: MIN, topUp: true });
    expect(amountToFinish(1_000_000n, 900_000n, MIN)).toEqual({ amount: MIN, topUp: false });
    expect(amountToFinish(1_000_000n, 500_000n, MIN)).toEqual({ amount: 500_000n, topUp: false });
    expect(amountToFinish(1_000_000n, 0n, MIN)).toBeNull();
    expect(amountToFinish(1_000_000n, 1_000_000n, MIN)).toBeNull();
    expect(amountToFinish(null, 5n, MIN)).toBeNull();
  });
  it('shows a request as almost paid when what is missing is below the minimum', () => {
    expect(requestPayState(1_000_000n, 0n, MIN)).toBe('none');
    expect(requestPayState(1_000_000n, 500_000n, MIN)).toBe('partial');
    expect(requestPayState(1_000_000n, 950_000n, MIN)).toBe('almost');
    expect(requestPayState(1_000_000n, 1_000_000n, MIN)).toBe('paid');
    expect(requestPayState(null, 1n, MIN)).toBe('paid');
  });
});

describe('link: platform for the consent text', () => {
  // Same format as server/src/util/bindtoken.ts: base64url("<handle>|<expiry>|<nonce>") "." base64url(mac)
  const tok = (handle: string) => `${Buffer.from(`${handle}|1765500000|${'ab'.repeat(16)}`).toString('base64url')}.${'m'.repeat(43)}`;
  it('reads the platform from the token payload', () => {
    expect(tokenPlatform(tok('discord:123456789'))).toBe('discord');
    expect(tokenPlatform(tok('telegram:42'))).toBe('telegram');
    expect(tokenPlatform(tok('x:42'))).toBeNull();
    expect(tokenPlatform('abc.DEF-123')).toBeNull();
    expect(tokenPlatform('!!!')).toBeNull();
  });
  it('the token names the platform (&p= cannot override it); label fallback "Discord/Telegram"', () => {
    expect(parseLinkTarget(`#t=${tok('telegram:42')}&p=discord`, '')).toEqual({ kind: 'bind', token: tok('telegram:42'), platform: 'telegram' });
    expect(platformLabel('discord')).toBe('Discord');
    expect(platformLabel('telegram')).toBe('Telegram');
    expect(platformLabel(undefined)).toBe('Discord/Telegram');
  });
  it('parses delivered and remaining from /api/link', () => {
    expect(parseLinkResult({ txHash: 'H', delivered: 5, deliveredAmount: 1, remaining: 3 })).toEqual({ txHash: 'H', delivered: 5, remaining: 3, remainingCapped: false, alreadyLinked: false });
    expect(parseLinkResult({ txHash: 'H', delivered: '2', remaining: '0' })).toEqual({ txHash: 'H', delivered: 2, remaining: 0, remainingCapped: false, alreadyLinked: false });
    expect(parseLinkResult({ delivered: -1, remaining: 1.5 })).toEqual({ txHash: '', delivered: 0, remaining: null, remainingCapped: false, alreadyLinked: false });
    expect(parseLinkResult({})).toEqual({ txHash: '', delivered: 0, remaining: null, remainingCapped: false, alreadyLinked: false });
  });
});

describe('durations and deadlines', () => {
  it('rounds durations to one unit', () => {
    expect(roundedDuration(2 * 86400 + 23 * 3600)).toBe('3 days');
    expect(roundedDuration(6 * 86400 + 3 * 3600)).toBe('6 days');
    expect(roundedDuration(86400 - 600)).toBe('1 day');
    expect(roundedDuration(5 * 3600 + 20 * 60)).toBe('5 hours');
    expect(roundedDuration(42 * 60 + 10)).toBe('42 minutes');
    expect(roundedDuration(59 * 60 + 50)).toBe('1 hour');
    expect(roundedDuration(15)).toBe('15 seconds');
  });
  it('says "N minutes left (HH:MM)" under an hour, "Valid until …" otherwise', () => {
    const now = 1_765_500_000;
    expect(validUntilText(now + 12 * 60, now)).toMatch(/^12 minutes left \(\d\d:\d\d\)\.$/);
    expect(validUntilText(now + 30, now)).toMatch(/^1 minute left \(\d\d:\d\d\)\.$/);
    expect(validUntilText(now + 3 * 3600, now)).toMatch(/^Valid until .+\.$/);
  });
});

describe('shared helpers', () => {
  it('puts a link inside a sentence', () => {
    const node = { marker: true } as unknown as Node;
    expect(withLink('You can cancel it anytime in {mine}.', 'mine', node)).toEqual(['You can cancel it anytime in ', node, '.']);
    expect(withLink('Changed your mind? {mine} lets you cancel at any time.', 'mine', node))
      .toEqual(['Changed your mind? ', node, ' lets you cancel at any time.']);
    expect(withLink('No placeholder', 'mine', node)).toEqual(['No placeholder', ' ', node]);
  });
  it('links back to the chat app from a raw platform name', () => {
    expect(backToChatUrl('discord')).toBe('https://discord.com/app');
    expect(backToChatUrl('Discord')).toBe('https://discord.com/app');
    expect(backToChatUrl('x')).toBeNull();
    expect(backToChatUrl(undefined)).toBeNull();
  });
  it('requires a new decision when cost rises or a storage refund falls', () => {
    const shown = { fee: 11058n, deposit: 482200n, refund: 0n };
    expect(increased(shown, shown)).toBe(false);
    expect(increased(shown, { ...shown, deposit: 482201n })).toBe(true);
    expect(increased({ ...shown, refund: 1n }, shown)).toBe(true);
  });
});
