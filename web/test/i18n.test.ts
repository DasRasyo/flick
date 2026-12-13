import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/en';
import { keepUnit, t, tn } from '../src/i18n';

describe('i18n', () => {
  it('no string is empty', () => {
    for (const [k, v] of Object.entries(en)) expect(v.trim(), k).not.toBe('');
  });

  it('contains no alcohol wording (brand rule)', () => {
    const banned = /\b(cheers|toast|beer|wine|drink|shot|bar tab)\b|🍺|🍻|🥂|🍷|🍸|🍹/i;
    for (const v of Object.values(en)) expect(v).not.toMatch(banned);
  });

  it('has the new review keys', () => {
    for (const k of ['pay.paidHeading', 'pay.payAgain', 'pay.ctaRemaining', 'confirm.mobile', 'common.sendPage', 'picker.sendToMyself',
      'picker.sendToMyselfWarn', 'send.mobileNotice', 'server.err.unfunded', 'claim.self.cta', 'amount.err.ambiguous', 'onboard.never',
      'link.rebind.cta', 'common.addDiscord', 'common.addTelegram', 'count.payments.one', 'count.payments.other'] as const) {
      expect(en[k], k).toBeTruthy();
    }
  });

  it('uses the agreed copy', () => {
    expect(en['nav.mine']).toBe('My Flicks');
    expect(en['pay.ref']).toBe('Request ID');
  });

  it('never says "realm" to users', () => {
    for (const v of Object.values(en)) expect(v).not.toMatch(/realm/i);
  });

  it('pluralizes', () => {
    expect(tn('count.payments', 1)).toBe('1 payment');
    expect(tn('count.payments', 3)).toBe('3 payments');
    expect(t('request.paid', { total: '2', payments: tn('count.payments', 2) })).toBe('Paid ✓ — 2\u00a0GNOT received (2 payments).');
  });

  it('keeps "5 GNOT" together with a non-breaking space', () => {
    expect(keepUnit('Claim 2.5 GNOT now')).toBe('Claim 2.5 GNOT now');
    expect(t('claim.cta', { amount: '5' })).toBe('Claim 5 GNOT');
    expect(keepUnit('GNOT and 5 GNOTs')).toBe('GNOT and 5 GNOTs');
  });

  it('uses the current UI copy (exact)', () => {
    const want: Partial<Record<keyof typeof en, string>> = {
      'pay.mobile': 'Paying needs the Adena extension on a computer. Open this request there.',
      'common.sendPage': 'Send this page to my computer',
      'link.rebind.mobile': 'Changing the address needs Adena on a computer, with the wallet that is set now.',
      'onboard.step3Link': 'Then type /link to the bot again for a fresh link.',
      'link.consentText': 'Your {platform} user id will be publicly linked to this address on chain. To change it later, you will need this address in Adena.',
      'confirm.probation': 'Heads-up: {name} set this address recently. If the daily limit is reached, the full transfer waits on chain and may require a storage deposit. You can cancel while it waits.',
      'pay.paidLead': 'Someone already paid this. Only pay again if the requester asked you to.',
      'home.heroFoot': 'They only need a wallet address when they claim.',
      'home.mobileHint': 'Send with Adena on desktop. Claim or request here.',
      'claim.self.to': 'Goes to',
      'send.bd.feeNote': 'Flick charges no platform fee. The relay fee pays for the claim or a refund after expiry. You get it back if you cancel before either happens.',
      'send.bd.storage': 'Storage (est.)',
      'send.bd.storageNote': 'Pays for keeping the Flick on chain: usually about 0.03 GNOT, up to about 0.4 GNOT once while the contract is new. Comes back to you only if you cancel.',
      'picker.tickFirst': 'Tick “I checked it” above first.',
      'picker.valid': '✓ Valid g1 address',
      'mine.keep': 'Keep it',
      'mine.cancelled': 'Cancelled: {amount} GNOT and the {fee} GNOT relay fee are back in your wallet.',
      'mine.st.closed': 'No longer claimable',
      'send.bd.network': 'Network fee',
      'mine.cancelConfirm': 'Yes, cancel and refund {amount} GNOT',
      'common.pickAddressFirst': 'Choose an address above first.',
      'amount.err.ambiguous': 'This amount could be read two ways. Write 1000 for a thousand, 1.5 for one and a half, or 2.1250 for 2.125.',
      'claim.done.title': '{amount} GNOT is yours!',
      'claim.done.lead': 'Sent to your address. It’s free: you paid nothing.',
      'request.res.paidTitle': 'You got paid!',
      'wallet.err.accountChanged': 'Your Adena account changed. Nothing was sent; check which account is connected and try again.',
      'mine.showMore': 'Show {n} more',
      'server.err.intentExpired': 'This confirmation link has expired. Ask the bot for a new one.',
      'claim.backTo': 'Back to {platform}',
    };
    for (const [k, e] of Object.entries(want) as [keyof typeof en, string][]) {
      expect(en[k], k).toBe(e);
    }
  });

  it('uses the current UI copy, part 2 (exact)', () => {
    const want: Partial<Record<keyof typeof en, string>> = {
      'confirm.done.title': '{amount} GNOT sent to {name}',
      'confirm.done.lead': 'Your transaction is confirmed on chain.',
      'onboard.step1': 'Install Adena (free, for Chrome or Firefox):',
      'home.finalTitle': 'Bring Flick to your community.',
      'footer.tagline': 'The social payment layer for Gno.land.',
      'send.res.cancelHint': 'Changed your mind? You can cancel it anytime in {mine}.',
      'picker.orPaste': 'Have a g1 address in another wallet?',
      'claim.done.passOn': 'Send a Flick to someone',
      'confirm.feeUnbound': 'The relay fee lets {name} claim the full amount without paying gas. You get the fee back if the transfer goes through directly.',
    };
    for (const [k, e] of Object.entries(want) as [keyof typeof en, string][]) {
      expect(en[k], k).toBe(e);
    }
    expect('confirm.done.amount' in en).toBe(false);
    expect(t('send.res.cancelHint')).toContain('{mine}');
  });

  it('never says "Gno address" or hard-codes a 0.02 GNOT fee', () => {
    for (const v of Object.values(en)) {
      expect(v).not.toMatch(/Gno address/i);
      expect(v).not.toMatch(/0[.,]02\b/);
    }
  });

  it('uses typographic apostrophes', () => {
    for (const [k, v] of Object.entries(en)) expect(v, k).not.toMatch(/[a-z]'[a-z]/i);
  });
});
