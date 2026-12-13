import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/en';
import { loadConfig, type FlickConfig } from '../src/lib/config';
import { abciQuery } from '../src/lib/rpc';
import { postLink, registerIntentSender, relayClaim, isRelayUnavailable, parseIntent, parseLinkResult, RELAY_SIDE_CODES, ServerError, serverErrorKey } from '../src/lib/server';

const ENGLISH = 'The relay said something in English';
const err = (status: number, code = '', reason = '') => new ServerError(ENGLISH, status, code, reason);

describe('server error codes → i18n keys', () => {
  const codes: [number, string, string, keyof typeof en][] = [
    [503, 'relay_unfunded', '', 'server.err.unfunded'],
    [503, 'chain_unavailable', '', 'server.err.chainDown'],
    [503, 'busy', '', 'server.err.busy'],
    [503, 'gas_price_high', '', 'server.err.gasHigh'],
    [409, 'fee_too_low', '', 'server.err.feeTooLow'],
    [409, 'claim_rejected', '', 'server.err.claimRejected'],
    [409, 'claim_rejected', 'gone', 'claim.err.gone'],
    [409, 'claim_rejected', 'bad_recipient', 'server.err.badRecipient'],
    [409, 'claim_rejected', 'something_new', 'server.err.claimRejected'],
    [409, 'claim_in_progress', '', 'server.err.claimInProgress'],
    [503, 'claim_pending', '', 'server.err.claimPending'],
    [409, 'bind_rejected', '', 'server.err.bindRejected'],
    [409, 'bind_rejected', 'attester', 'server.err.attester'],
    [409, 'already_bound', '', 'server.err.alreadyBound'],
    [410, 'token_expired', '', 'server.err.tokenExpired'],
    [409, 'token_used', '', 'server.err.tokenUsed'],
    [409, 'sender_set', '', 'confirm.err.otherWallet'],
    [410, 'intent_expired', '', 'server.err.intentExpired'],
    [429, 'rate_limited', '', 'server.err.rateLimited'],
    [404, 'not_found', '', 'server.err.notFound'],
    [0, '', '', 'server.err.network'],
    [502, '', '', 'server.err.unavailable'],
  ];
  it.each(codes)('%i %s %s → %s', (status, code, reason, key) => {
    expect(serverErrorKey(err(status, code, reason))).toBe(key);
  });

  it('every mapped key exists in English and never contains the server text', () => {
    for (const [status, code, reason] of codes) {
      const key = serverErrorKey(err(status, code, reason))!;
      expect(en[key], key).toBeTruthy();
      expect(en[key]).not.toContain(ENGLISH);
      expect(en[key]).not.toContain('{why}');
    }
  });

  it('unknown 4xx codes fall back to the server text (null key)', () => {
    expect(serverErrorKey(err(400, 'brand_new_code'))).toBeNull();
    expect(serverErrorKey(err(409))).toBeNull();
  });
});

describe('self-submit on /c is offered only for relay-side failures', () => {
  it.each([...RELAY_SIDE_CODES])('%s → offered', (code) => {
    expect(isRelayUnavailable(err(code === 'fee_too_low' ? 409 : 503, code))).toBe(true);
  });
  it('treats 409 fee_too_low like relay-unavailable', () => {
    expect(isRelayUnavailable(err(409, 'fee_too_low'))).toBe(true);
  });
  it('network errors and code-less 5xx are relay-side', () => {
    expect(isRelayUnavailable(err(0))).toBe(true);
    expect(isRelayUnavailable(err(502))).toBe(true);
  });
  it.each(['claim_rejected', 'claim_in_progress', 'bad_signature', 'bad_address', 'not_found', 'rate_limited'])('%s → not offered', (code) => {
    expect(isRelayUnavailable(err(409, code))).toBe(false);
  });
  it('not for claim_pending (the claim may still land: never submit it twice)', () => {
    expect(RELAY_SIDE_CODES.has('claim_pending')).toBe(false);
    expect(isRelayUnavailable(err(503, 'claim_pending'))).toBe(false);
  });
  it('claim_pending copy', () => {
    expect(en['server.err.claimPending']).toBe('Your claim was sent but not yet confirmed. Checking whether it went through: please wait here before trying again.');
  });
  it('not for non-server errors', () => {
    expect(isRelayUnavailable(new Error('x'))).toBe(false);
  });
});

describe('/api/link result', () => {
  it('reads remainingCapped strictly', () => {
    expect(parseLinkResult({ txHash: 'H', delivered: 5, remaining: 3, remainingCapped: true })).toEqual({ txHash: 'H', delivered: 5, remaining: 3, remainingCapped: true, alreadyLinked: false });
    expect(parseLinkResult({ remaining: 3, remainingCapped: 'true' }).remainingCapped).toBe(false);
    expect(parseLinkResult({ remaining: 3 }).remainingCapped).toBe(false);
  });

  it('reads alreadyLinked strictly (retry after a lost answer)', () => {
    expect(parseLinkResult({ txHash: '', delivered: 0, remaining: 0, alreadyLinked: true })).toMatchObject({ alreadyLinked: true, txHash: '' });
    expect(parseLinkResult({ alreadyLinked: 'true' }).alreadyLinked).toBe(false);
    expect(parseLinkResult({}).alreadyLinked).toBe(false);
  });
  it('has the capped and on-their-way copy', () => {
    expect(en['link.done.remaining.other']).toBe('{n} more are waiting due to a daily limit. Check /claim later.');
    expect(en['link.done.onTheWay.other']).toBe('{n} more are still waiting. Check /claim later.');
  });
});

describe('intent body shape', () => {
  const IID = '0123456789abcdef0123456789abcdef';
  const good = { id: IID, platform: 'discord', recipientHandle: 'discord:42', recipientName: 'A', senderName: 'm', amount: 5000000, memo: '', status: 'pending', recipientBound: false, expiresAt: 1 };
  it('accepts a well-formed body', () => {
    const i = parseIntent(good, IID);
    expect(i.amount).toBe(5000000n);
    expect(i.recipientHandle).toBe('discord:42');
  });
  it('turns a malformed body into a translated server error, not a raw JS error', () => {
    for (const body of [null, 'x', [good], {}, { ...good, amount: '5.5' }, { ...good, amount: -1 }, { ...good, amount: 0 }, { ...good, amount: { a: 1 } },
      { ...good, recipientHandle: undefined }, { ...good, status: 5 }, { ...good, id: 'f'.repeat(32) }]) {
      let e: unknown = null;
      try {
        parseIntent(body, IID);
      } catch (x) {
        e = x;
      }
      expect(e, JSON.stringify(body)).toBeInstanceOf(ServerError);
      expect(serverErrorKey(e as ServerError)).toBe('server.err.unavailable');
    }
  });
});

describe('interrupted responses', () => {
  const cfg = { rpcUrl: 'http://rpc', serverUrl: 'http://relay' } as FlickConfig;
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['config', 'rpc', 'relay'])('keeps a deadline until the %s response body finishes', async (source) => {
    vi.useFakeTimers();
    let aborted = false;
    vi.stubGlobal('fetch', async (_url: string, { signal }: RequestInit) => ({
      ok: true, status: 200,
      json: () => new Promise((_, reject) => {
        signal?.addEventListener('abort', () => { aborted = true; reject(new Error('network stopped')); });
      }),
    }));
    const call = source === 'config' ? loadConfig() : source === 'rpc'
      ? abciQuery(cfg, 'vm/qeval', 'Config()') : relayClaim(cfg, 1, 'address', 'signature');
    const outcome = call.catch(e => e);
    await vi.advanceTimersByTimeAsync(source === 'relay' ? 60_000 : 15_000);
    expect(aborted).toBe(true);
    expect(await outcome).toBeInstanceOf(Error);
  });

  it('does not confirm a claim, link or sender from an empty success payload', async () => {
    vi.stubGlobal('fetch', async () => Response.json({}));
    await expect(relayClaim(cfg, 1, 'a', 's')).rejects.toMatchObject({ status: 0 });
    await expect(postLink(cfg, 'token', 'a')).rejects.toMatchObject({ code: 'bad_response' });
    await expect(registerIntentSender(cfg, 'id', 'a')).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('preserves the explicit already-linked retry response', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ alreadyLinked: true, txHash: '' }));
    await expect(postLink(cfg, 'token', 'a')).resolves.toMatchObject({ alreadyLinked: true });
  });
});
