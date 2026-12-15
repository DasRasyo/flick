import { confirmedEvent } from '../lib/txresult';
import { cfg, wallet } from '../env';
import { t } from '../i18n';
import { gnowebRealmUrl } from '../lib/config';
import { isAddress } from '../lib/bech32';
import { actionPath } from '../lib/action-links';
import { claimMessage, claimUrl, parseFragment, pastedClaimPath, pubKeyFromSeed, signClaim } from '../lib/linkkey';
import { envelopeOf, realmClaimMessage, type Envelope } from '../lib/realm';
import { currentGasFee, fallbackGasFee, gasFeeOk, gasWantedFor } from '../lib/gas';
import { isRelayUnavailable, relayClaim, ServerError, serverErrorKey } from '../lib/server';
import { isMobile, nowSeconds, watchUntilGone } from '../lib/util';
import { waitForProvider, WalletError } from '../lib/wallet';
import type { PageCtx } from '../router';
import {
  errorExtra,
  focusLost,
  focusTitle,
  addr,
  addressPicker,
  emptyPickerDraft,
  busy,
  button,
  card,
  celebrate,
  countdown,
  disabledHint,
  errorText,
  extLink,
  field,
  fieldId,
  fmt,
  formatDate,
  gnot,
  navLink,
  onboardingBox,
  pageHead,
  requireAccount,
  shareOrCopyButton,
  statusBox,
  txLine,
} from '../ui/components';
import { h, mount } from '../ui/dom';

interface Secret {
  id: number;
  seedHex: string;
  pubKeyHex: string;
  /** Address a claim from this tab was sent to (its answer may have been lost). */
  tried?: string;
}

// The link secret lives in memory and in this tab's sessionStorage (so a
// reload still works). Never localStorage, never the network. The entry is
// removed once the claim succeeds or the Flick is gone.
let secret: Secret | null = null;
let claimed: { id: number; amount: bigint; to: string; txHash: string; selfFee?: bigint } | null = null;
let pickerDraft = emptyPickerDraft();

// Keep old Onyx sessions separate even when both realms have the same ID.
function sessionKey(id: number): string {
  return (cfg().chainId === 'gnoland-1' ? 'flick.claim.gnoland-1.' : 'flick.claim.') + id;
}

function saveSecret(id: number, seedHex: string): void {
  try {
    sessionStorage.setItem(sessionKey(id), JSON.stringify({ seedHex, at: Date.now() }));
  } catch {
    /* storage unavailable: memory only */
  }
}

declare global {
  interface Window {
    /** Dev-only E2E hook: a shorter watch after an unclear relay answer. Ignored in production builds. */
    __FLICK_TEST_CLAIM_WATCH__?: { windowMs: number; everyMs: number };
  }
}

/**
 * After an unclear relay answer (claim_pending, or no answer at all) the page
 * watches the Flick this long before offering to claim again: the server
 * answers within 45 s and drops what it hasn't started by then, and a
 * broadcast already under way ends within gnokey's 60 s timeout.
 */
const CLAIM_WATCH = { windowMs: 90_000, everyMs: 5_000 };

function claimWatch(): { windowMs: number; everyMs: number } {
  if (import.meta.env.DEV) {
    const w = window.__FLICK_TEST_CLAIM_WATCH__;
    if (w) return w;
  }
  return CLAIM_WATCH;
}

/** Remembers where a claim from this tab went, so a reload after a lost answer can say so. */
function markTried(id: number, seedHex: string, to: string): void {
  try {
    sessionStorage.setItem(sessionKey(id), JSON.stringify({ seedHex, at: Date.now(), tried: to }));
  } catch {
    /* storage unavailable: memory only */
  }
}

function dropSecret(id: number): void {
  try {
    sessionStorage.removeItem(sessionKey(id));
  } catch {
    /* ignore */
  }
}

/** Restore only the Flick associated with this history entry. Two links
 * may both display /c, but Back must never substitute the more recent one. */
function restoreSecret(id: number): Secret | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(sessionKey(id)) ?? 'null') as { seedHex?: unknown; tried?: unknown } | null;
    if (!v || typeof v.seedHex !== 'string') return null;
    const tried = typeof v.tried === 'string' && isAddress(v.tried) ? v.tried : undefined;
    return { id, seedHex: v.seedHex, pubKeyHex: pubKeyFromSeed(v.seedHex), tried };
  } catch {
    return null;
  }
}

function captureFragment(): void {
  if (!location.hash) return;
  const f = parseFragment(location.hash);
  // Remove the secret from the address bar and the current history entry right
  // away. (The browser may still keep the original URL in its history
  // database; on a shared computer, claim at once or clear that history.)
  history.replaceState(f ? { flickClaimId: f.id } : null, '', actionPath(cfg().chainId, '/c'));
  if (!f) {
    secret = null;
    return;
  }
  try {
    secret = { id: f.id, seedHex: f.seedHex, pubKeyHex: pubKeyFromSeed(f.seedHex) };
    saveSecret(f.id, f.seedHex);
    claimed = null;
  } catch {
    secret = null;
  }
}

export default function claim(ctx: PageCtx) {
  pickerDraft = emptyPickerDraft();
  const hadHash = location.hash.length > 1;
  captureFragment();
  ctx.setTitle(t('claim.title'));
  const root = h('div', { class: 'page page-claim' });

  const entryId = history.state?.flickClaimId;
  if (claimed && !hadHash && claimed.id === entryId) {
    mount(root, successView(claimed));
    return root;
  }
  if (!hadHash && secret?.id !== entryId) {
    secret = Number.isSafeInteger(entryId) && entryId > 0 ? restoreSecret(entryId) : null;
  }
  if (!secret) {
    mount(root, missingView(ctx, hadHash));
    return root;
  }
  mount(root, pageHead(t('claim.title')), card(h('div', { class: 'loading', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), t('claim.loading'))));
  void load(ctx, root, secret);
  return root;
}

async function load(ctx: PageCtx, root: HTMLElement, s: Secret): Promise<void> {
  let env: Envelope | null;
  try {
    env = await envelopeOf(cfg(), s.id);
  } catch (e) {
    if (ctx.signal.aborted) return;
    const retry = button(t('common.retry'), () => void load(ctx, root, s), 'btn btn-secondary');
    mount(root, pageHead(t('claim.title')), card(h('p', { role: 'alert' }, errorText(e)), retry));
    return;
  }
  if (ctx.signal.aborted) return;
  if (!env) {
    dropSecret(s.id);
    mount(
      root,
      pageHead(t('claim.gone.title'), t('claim.gone.text')),
      card(
        // A claim from this tab may have landed although its answer was lost (relay restart, network).
        s.tried ? h('p', null, t('claim.gone.tried'), ' ', addr(s.tried, true)) : null,
        h('p', null, t('claim.gone.help')),
        h('div', { class: 'btn-row' }, navLink('/send', t('claim.ctaOwn'), 'btn btn-primary'))),
    );
    return;
  }
  if (env.kind !== 'link' || env.key !== s.pubKeyHex) {
    dropSecret(s.id);
    mount(root, pageHead(t('claim.mismatch.title'), t('claim.mismatch.text')), card(navLink('/', t('common.home'), 'btn btn-secondary')));
    return;
  }
  mount(root, readyView(ctx, root, s, env));
}

function readyView(ctx: PageCtx, root: HTMLElement, s: Secret, env: Envelope): HTMLElement {
  const expired = env.expired || env.expires <= nowSeconds();
  const status = statusBox();
  let to: string | null = null;
  const claimBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block', disabled: true }, t('claim.cta', { amount: fmt(env.amount) }));
  /** Set when claiming again makes no sense now (gone, or sent but not confirmed yet). */
  let locked = false;
  let selfSubmitting = false;
  const why = disabledHint(claimBtn);
  why.update(t('common.pickAddressFirst'));
  const selfBox = h('div', { class: 'self-submit', hidden: true });
  const onboard = h('div');
  // Phones already get the picker's "No wallet yet? … send this link to myself" box: show only one.
  if (!isMobile()) {
    void waitForProvider(800).then((p) => {
      if (!p && !ctx.signal.aborted) mount(onboard, onboardingBox(env.expires));
    });
  }

  const done = (txHash: string, recipient: string, selfFee?: bigint) => {
    if (secret !== s && secret?.id === s.id && secret.seedHex !== s.seedHex) return;
    dropSecret(s.id);
    if (secret !== s) return;
    claimed = { id: s.id, amount: env.amount, to: recipient, txHash, selfFee };
    secret = null;
    if (!ctx.signal.aborted) {
      mount(root, successView(claimed));
      focusTitle();
    }
  };

  /** The relay is down or out of gas money: let the recipient submit the same signed claim. */
  const offerSelfSubmit = async (recipient: string, sig: string) => {
    if (isMobile()) return;
    let gas: bigint;
    try {
      gas = await currentGasFee(cfg(), 'ClaimLink');
    } catch {
      gas = fallbackGasFee(cfg(), gasWantedFor(cfg(), 'ClaimLink'));
    }
    if (ctx.signal.aborted || to !== recipient) return;
    if (!gasFeeOk(gas, gasWantedFor(cfg(), 'ClaimLink'))) {
      // The wallet would refuse this fee anyway: don't offer a button that can only fail.
      mount(selfBox, h('p', { class: 'help' }, t('claim.self.tooHigh', { gas: fmt(gas) })));
      selfBox.hidden = false;
      return;
    }
    const st = statusBox();
    // The relay is down: submitting it yourself is now the main way forward.
    const btn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block' }, t('claim.self.cta'));
    // Runs while the claim button is busy: swap only the style classes (keep its spinner class).
    claimBtn.classList.replace('btn-primary', 'btn-secondary');
    claimBtn.classList.remove('btn-lg');
    let gone = false;
    btn.addEventListener('click', () => void busy(btn, async () => {
      if (gone || locked || selfSubmitting || claimBtn.hasAttribute('aria-busy')) return;
      selfSubmitting = true;
      claimBtn.disabled = true;
      st.clear();
      let account;
      try {
        st.set('busy', t('send.st.connecting'));
        account = await requireAccount();
        // The relay may have landed it meanwhile (e.g. after a timeout): re-check
        // right before asking the wallet, so nobody pays gas for a refused claim.
        st.set('busy', t('claim.st.checking'));
        if ((await envelopeOf(cfg(), s.id)) === null) {
          dropSecret(s.id);
          st.set('error', t('claim.err.gone'));
          // Both buttons are switched off below, once busy() is done (focus then moves to this message).
          claimBtn.disabled = true;
          locked = true; // also when the address is changed afterwards
          gone = true;
          return;
        }
        if (to !== recipient || selfBox.hidden) return;
        st.set('busy', t('claim.self.st'));
        const tx = await wallet().call(account.address, 'ClaimLink', [String(s.id), recipient, sig], 0n, ctx.signal,
          (networkFee) => to === recipient && !selfBox.hidden && gas === networkFee);
        locked = true;
        if (!await confirmedEvent(cfg(), tx, 'Claimed', {
          id: String(s.id), to: recipient, amount: String(env.amount), relayer: account.address,
        })) {
          selfBox.hidden = true;
          status.set('warn', t(tx.hash ? 'common.unconfirmed' : 'common.replyLost'), tx.hash ? txLine(tx.hash) : null);
          focusStatus(status.el);
          return;
        }
        done(tx.hash, recipient, env.fee);
      } catch (e) {
        if (e instanceof WalletError && e.kind === 'reviewChanged' && !selfBox.hidden && to === recipient) {
          await offerSelfSubmit(recipient, sig);
          status.set('warn', errorText(e));
          return;
        }
        st.set('error', errorText(e), errorExtra(e));
      }
    }).then(() => {
      selfSubmitting = false;
      claimBtn.disabled = !to || locked;
      // Keep both buttons off once the Flick is gone.
      if (gone) {
        const had = document.activeElement === btn;
        btn.disabled = claimBtn.disabled = true;
        if (had || focusLost()) focusStatus(st.el);
      }
    }));
    const textId = fieldId('self-text');
    btn.setAttribute('aria-describedby', textId);
    mount(
      selfBox,
      h('h3', { class: 'card-subtitle' }, t('claim.self.title')),
      h('p', { class: 'help', id: textId }, t('claim.self.text', { gas: fmt(gas), fee: fmt(env.fee) })),
      h('p', { class: 'help' }, t('claim.self.to'), ' ', addr(recipient, true)),
      btn,
      st.el,
    );
    selfBox.hidden = false;
    // The relay is down and the claim button was disabled while it tried: keyboard focus
    // goes to the way forward instead of falling back to the top of the page.
    if (focusLost() || document.activeElement === claimBtn) btn.focus({ preventScroll: true });
  };

  const picker = addressPicker({
    signal: ctx.signal,
    confirmPaste: true,
    purpose: 'claim',
    draft: pickerDraft,
    // Desktop without Adena: the 3-step box below is the only install help; start on "Paste an address".
    onboardingShown: !isMobile(),
    onChange: (a, needsTick) => {
      to = a;
      claimBtn.disabled = !a || locked || selfSubmitting;
      why.update(a ? null : needsTick ? t('picker.tickFirst') : t('common.pickAddressFirst'));
      selfBox.hidden = true;
      // Back to the main button: swap only the style classes (keep is-busy and its spinner).
      claimBtn.classList.replace('btn-secondary', 'btn-primary');
      claimBtn.classList.add('btn-lg');
    },
    mobileHelp: { link: () => claimUrl(location.origin, { id: s.id, seedHex: s.seedHex }, cfg().chainId), expires: env.expires },
  });

  claimBtn.addEventListener('click', () =>
    void busy(claimBtn, async () => {
      if (!to || locked || selfSubmitting) return;
      selfBox.hidden = true;
      status.set('busy', t('claim.st.signing'));
      const recipient = to;
      const c = cfg();
      const msg = claimMessage({ chainId: c.chainId, realmPath: c.realmPath, id: s.id, pubKeyHex: s.pubKeyHex, to: recipient });
      try {
        // Cross-check with the realm so a misconfigured network can't waste the claim.
        const onChain = await realmClaimMessage(c, s.id, s.pubKeyHex, recipient);
        if (ctx.signal.aborted) return;
        if (to !== recipient) {
          status.set('warn', t('common.destinationChanged'));
          return;
        }
        if (onChain !== msg) {
          status.set('error', t('claim.err.network'));
          return;
        }
      } catch (e) {
        status.set('error', errorText(e), errorExtra(e));
        return;
      }
      const sig = signClaim(s.seedHex, msg);
      // A claim from this tab already went to this address (its answer may have been lost).
      const triedBefore = s.tried === recipient;
      s.tried = recipient;
      markTried(s.id, s.seedHex, recipient);
      status.set('busy', t('claim.st.relaying'));
      try {
        const res = await relayClaim(c, s.id, recipient, sig);
        done(res.txHash, recipient);
      } catch (e) {
        // The envelope may have been claimed/cancelled meanwhile: re-check.
        let gone = false;
        try {
          gone = (await envelopeOf(c, s.id)) === null;
        } catch {
          /* keep the original error */
        }
        // No answer at all (timeout, network): the relay may still be sending it.
        const noAnswer = e instanceof ServerError && (e.status === 0 || (!e.code && [502, 504].includes(e.status)));
        // Sent but not confirmed (or no answer): it may still land, so no retry and no self-submit yet.
        const pending = noAnswer || (e instanceof ServerError && e.code === 'claim_pending');
        if (gone) {
          // No clear answer from the relay, or an earlier claim from this tab went
          // to this address: the claim may well be the one that went through.
          const unclear = triedBefore || !(e instanceof ServerError) || e.status === 0 || e.status >= 500;
          if (unclear) status.set('warn', t('claim.err.goneMaybeYours', { to: recipient }));
          else status.set('error', t('claim.err.gone'));
          locked = true;
        } else if (pending) {
          locked = true;
          status.set('warn', noAnswer ? t('claim.st.noAnswer') : errorText(e));
          const outcome = await watchUntilGone(async () => (await envelopeOf(c, s.id)) === null, { ...claimWatch(), signal: ctx.signal });
          if (outcome === 'aborted') return;
          if (outcome === 'gone') {
            status.set('warn', t('claim.err.goneMaybeYours', { to: recipient }));
            return;
          }
          if (outcome === 'unknown') {
            // The relay may have submitted. Retry the read, never the transfer.
            const retry = button(t('claim.checkStatus'), () => void load(ctx, root, s), 'btn btn-secondary');
            status.set('warn', t('claim.err.unverified'), retry);
            return;
          }
          // The chain still shows this Flick as open after the relay deadline.
          locked = false;
          claimBtn.disabled = !to;
          status.set('warn', t('claim.err.notLanded'));
          await offerSelfSubmit(recipient, sig);
        } else {
          const unavailable = isRelayUnavailable(e);
          // Relay down / out of gas money is not the user's fault and the GNOT is safe: warn, not error.
          const known = e instanceof ServerError && serverErrorKey(e) !== null;
          status.set(
            unavailable ? 'warn' : 'error',
            !known && e instanceof ServerError && e.status >= 400 && e.status < 500 ? t('claim.err.rejected', { why: e.message }) : errorText(e),
          );
          if (unavailable) await offerSelfSubmit(recipient, sig);
        }
      }
    }).then(() => {
      // busy() re-enables the button when it is done: keep it off when locked.
      if (locked) {
        const had = document.activeElement === claimBtn;
        claimBtn.disabled = true;
        if (had || focusLost()) focusStatus(status.el);
      }
    }),
  );

  return h(
    'div',
    null,
    pageHead(t('claim.ready.title'), t('claim.ready.lead'), t('claim.ready.eyebrow')),
    h(
      'section',
      { class: 'envelope', 'aria-label': t('claim.envelopeLabel') },
      h('div', { class: 'envelope-amount' }, gnot(env.amount, 'amount amount-xl')),
      env.memo ? h('blockquote', { class: 'envelope-memo' }, h('p', null, env.memo)) : null,
      h('dl', { class: 'envelope-meta' },
        h('div', null, h('dt', null, t('claim.from')), h('dd', null, addr(env.sender))),
        h('div', null, h('dt', null, t('claim.expires')), h('dd', null, countdown(env.expires, ctx.signal), h('span', { class: 'meta-sub' }, formatDate(env.expires)))),
        h('div', null, h('dt', null, t('claim.youPay')), h('dd', { class: 'pay-nothing' }, t('claim.nothing')))),
    ),
    expired ? h('div', { class: 'status status-warn' }, h('div', { class: 'status-body' }, h('p', null, t('claim.expired')))) : null,
    card(h('h2', { class: 'card-title' }, t('claim.whereTitle')), picker, claimBtn, why.el, status.el, selfBox, onboard),
    h('p', { class: 'fine-print' }, t('claim.finePrint')),
  );
}

function successView(c: { amount: bigint; to: string; txHash: string; selfFee?: bigint }): HTMLElement {
  return h(
    'div',
    { class: 'result' },
    celebrate(),
    pageHead(t('claim.done.title', { amount: fmt(c.amount) }), c.selfFee === undefined
      ? t('claim.done.lead') : t('claim.done.self', { fee: fmt(c.selfFee) }), t('claim.done.eyebrow')),
    card(
      h('p', null, t('claim.done.to'), ' ', addr(c.to, true)),
      h('p', null, h('strong', null, t('claim.done.next', { network: cfg().chainName }))),
      c.txHash ? txLine(c.txHash) : null,
      h('p', null, extLink(gnowebRealmUrl(cfg()), t('claim.done.realm'), 'inline-link')),
    ),
    passItOn(),
  );
}

/**
 * "Pass it on": one button. On a computer it opens /send; on a phone (no Adena
 * there) it shares a short invitation to try Flick via the device share sheet.
 */
function passItOn(): HTMLElement {
  const mobile = isMobile();
  return card(
    h('h2', { class: 'card-title' }, t('claim.done.ctaTitle')),
    h('p', null, mobile ? t('claim.done.ctaTextMobile') : t('claim.done.ctaText')),
    mobile
      ? shareOrCopyButton({ title: 'Flick', text: t('claim.done.shareText'), url: `${location.origin}/` }, t('claim.done.passOn'), 'btn btn-primary')
      : navLink('/send', t('claim.done.passOn'), 'btn btn-primary'),
  );
}

function missingView(ctx: PageCtx, hadHash: boolean): HTMLElement {
  const input = h('input', { type: 'text', class: 'input mono', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'https://…' + actionPath(cfg().chainId, '/c') + '#…' });
  const f = field({ label: t('claim.missing.pasteLabel'), input, id: fieldId('paste-link') });
  const go = h('button', { type: 'submit', class: 'btn btn-primary' }, t('claim.missing.open'));
  const form = h('form', { class: 'form' }, f.el, go);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const path = pastedClaimPath(input.value, location.origin, cfg().chainId);
    if (!path) {
      f.setError(t('claim.missing.invalid'));
      return;
    }
    input.value = '';
    ctx.navigate(path, true);
  });
  return h(
    'div',
    null,
    pageHead(hadHash ? t('claim.bad.title') : t('claim.missing.title'), hadHash ? t('claim.bad.text') : t('claim.missing.text')),
    card(form),
  );
}

/** Keeps keyboard focus near the outcome when the control it was on is switched off for good. */
function focusStatus(el: HTMLElement): void {
  // The status box's wrapper has no box of its own: focus the region that shows the message.
  const target = el.querySelector<HTMLElement>('.status:not(:empty)') ?? el;
  if (!target.isConnected) return;
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
}
