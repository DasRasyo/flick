import { confirmedEvent } from '../lib/txresult';
import { cfg, wallet, walletState, onWalletChange } from '../env';
import { t, tn } from '../i18n';
import { normalizeAddress } from '../lib/bech32';
import { bindingOf, type Binding } from '../lib/realm';
import { verifyLink } from '../ui/verification';
import { postLink, ServerError } from '../lib/server';
import { isHandle, isMobile } from '../lib/util';
import { waitForProvider } from '../lib/wallet';
import type { PageCtx } from '../router';
import {
  errorExtra,
  focusTitle,
  addr,
  addressPicker,
  busy,
  button,
  card,
  celebrate,
  disabledHint,
  errorText,
  extLink,
  field,
  fieldId,
  navLink,
  notice,
  onboardingBox,
  pageHead,
  requireAccount,
  shareOrCopyButton,
  statusBox,
  txLine,
  walletPanel,
} from '../ui/components';
import { h, mount } from '../ui/dom';

export type ChatPlatform = 'discord' | 'telegram';
export type LinkTarget =
  | { kind: 'bind'; token: string; platform?: ChatPlatform }
  | { kind: 'rebind'; handle: string }
  | { kind: 'bad'; rebind?: true };

const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{1,2048}$/;

/**
 * Reads what /link should do. The bind token lives in the fragment
 * (`/link#t=<token>`), which browsers never send to any server; `?t=` is still
 * accepted for old links. `#rebind=<handle>` opens the change-address flow.
 */
export function parseLinkTarget(hash: string, search: string): LinkTarget {
  const frag = new URLSearchParams(hash.replace(/^#/, ''));
  const query = new URLSearchParams(search.replace(/^\?/, ''));
  const rebind = frag.get('rebind');
  if (rebind !== null) {
    const handle = rebind.trim().toLowerCase();
    return isHandle(handle) ? { kind: 'rebind', handle } : { kind: 'bad', rebind: true };
  }
  // URLSearchParams decodes "+" as a space; tokens may contain "+", so read the raw value.
  const raw = rawParam(hash.replace(/^#/, ''), 't') ?? rawParam(search.replace(/^\?/, ''), 't');
  const token = (raw === null ? (frag.get('t') ?? query.get('t') ?? '') : safeDecode(raw)).trim();
  if (!TOKEN_RE.test(token)) return { kind: 'bad' };
  // Bind tokens always name a Discord/Telegram account in their clear-text part
  // (server/src/util/bindtoken.ts). One that doesn't is damaged: say so now,
  // instead of after the person has filled in the whole form.
  const platform = tokenPlatform(token);
  return platform ? { kind: 'bind', token, platform } : { kind: 'bad' };
}

function asPlatform(v: string | null | undefined): ChatPlatform | null {
  const p = (v ?? '').trim().toLowerCase();
  return p === 'discord' || p === 'telegram' ? p : null;
}

/**
 * The chat platform named inside a bind token. The token's first part is
 * base64url("<handle>|<expiry>|<nonce>") in clear text (only the MAC is
 * secret), so the page can say "Discord" or "Telegram" without asking the
 * server. Display only: the server verifies the token.
 */
export function tokenPlatform(token: string): ChatPlatform | null {
  const p64 = token.split('.')[0] ?? '';
  if (!/^[A-Za-z0-9_-]{4,400}$/.test(p64)) return null;
  let text: string;
  try {
    const b64 = p64.replace(/-/g, '+').replace(/_/g, '/');
    text = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  } catch {
    return null;
  }
  const handle = text.split('|')[0] ?? '';
  return isHandle(handle) ? asPlatform(handle.split(':')[0]) : null;
}

/** "Discord", "Telegram", or "Discord/Telegram" when unknown. */
export function platformLabel(p: ChatPlatform | null | undefined): string {
  return p === 'discord' ? 'Discord' : p === 'telegram' ? 'Telegram' : 'Discord/Telegram';
}

/**
 * Where "Back to Discord/Telegram" should go (after linking on a phone, after
 * confirming a bot send), or null. Accepts a raw platform name ("Discord").
 */
export function backToChatUrl(platform: string | null | undefined): string | null {
  const p = asPlatform(platform);
  if (p === 'telegram') return cfg().telegramBotUrl || null;
  if (p === 'discord') return 'https://discord.com/app';
  return null;
}

function rawParam(qs: string, name: string): string | null {
  for (const part of qs.split('&')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function platformOf(handle: string): string {
  return { discord: 'Discord', telegram: 'Telegram', x: 'X' }[handle.split(':')[0] ?? ''] ?? '';
}

export default function link(ctx: PageCtx) {
  ctx.setTitle(t('link.title'));
  const target = parseLinkTarget(location.hash, ctx.url.search);
  // Take the one-time token out of the address bar and the current history
  // entry (a screenshot or copied URL must not carry it). Browsers may still
  // keep the original URL in their history database; the token is single-use
  // and expires within minutes.
  if (target.kind === 'bind') {
    if (location.hash || ctx.url.search) history.replaceState(null, '', ctx.url.pathname);
  }
  const root = h('div', { class: 'page page-link' });
  if (target.kind === 'rebind') {
    ctx.setTitle(t('link.rebind.title'));
    mount(root, pageHead(t('link.rebind.title')), card(h('div', { class: 'loading', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), t('confirm.loading'))));
    void loadRebind(ctx, root, target.handle);
    return root;
  }
  if (target.kind === 'bad') {
    mount(root, pageHead(t('link.bad.title'), target.rebind ? t('link.rebind.bad') : t('link.bad.text')));
    return root;
  }
  const token = target.token;
  const platform = target.platform;

  let to: string | null = null;
  const status = statusBox();
  // Described by the text it agrees to (who can see the link between account and address).
  const consent = h('input', { type: 'checkbox', class: 'checkbox', id: 'link-consent', 'aria-describedby': 'link-consent-text' });
  const btn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block', disabled: true }, t('link.cta'));
  const why = disabledHint(btn);
  const challenge = h('div');
  const digits = h('input', {
    class: 'input link-code', type: 'text', maxlength: 6, inputmode: 'numeric',
    autocomplete: 'one-time-code', id: 'link-code', 'aria-describedby': 'link-code-hint',
  });
  const codePanel = h('div', { hidden: true, class: 'link-code-panel' },
    h('label', { for: 'link-code' }, t('link.codeLabel')),
    h('p', { id: 'link-code-hint' }, t('link.codeHint')), digits);
  let proof: string | undefined;
  let verifying: AbortController | undefined;
  const clearVerification = () => {
    verifying?.abort();
    proof = undefined;
    digits.value = '';
    codePanel.hidden = true;
    btn.textContent = t('link.cta');
  };
  const sync = () => {
    btn.disabled = !(to && consent.checked) || (!codePanel.hidden && !/^\d{6}$/.test(digits.value));
    why.update(!to ? t('common.pickAddressFirst') : !consent.checked ? t('common.tickConsentFirst') : null);
  };
  digits.addEventListener('input', sync);
  digits.addEventListener('keydown', ev => { if (ev.key === 'Enter') btn.click(); });
  consent.addEventListener('change', () => {
    clearVerification();
    sync();
  });

  const picker = addressPicker({
    signal: ctx.signal,
    confirmPaste: true,
    purpose: 'link',
    onChange: (a) => {
      if (to !== a) clearVerification();
      to = a;
      sync();
    },
  });
  const onboard = h('div');
  // The only no-wallet box on this page (the picker has no phone note here: bind links are
  // short-lived and personal, so there is no "send this link to myself"). Step 3 says to
  // ask the bot for a fresh link.
  void waitForProvider(800).then((p) => {
    if (!p && !ctx.signal.aborted) mount(onboard, onboardingBox('link'));
  });

  btn.addEventListener('click', () => void busy(btn, async () => {
    if (!to || !consent.checked || btn.disabled) return;
    const destination = to;
    const attempt = new AbortController();
    verifying = attempt;
    const signal = AbortSignal.any([ctx.signal, attempt.signal]);
    const send = () => postLink(cfg(), token, destination, proof, codePanel.hidden ? undefined : digits.value);
    status.set('busy', t('link.st.linking'));
    try {
      const res = await send().catch(async e => {
        if (!(e instanceof ServerError) || e.code !== 'turnstile_required' || signal.aborted) throw e;
        status.set('busy', t('link.checking'));
        proof = await verifyLink(cfg().serverUrl, challenge, signal);
        if (signal.aborted) throw e;
        status.set('busy', t('link.st.linking'));
        return send();
      });
      if (ctx.signal.aborted) return;
      const lead = res.alreadyLinked && res.delivered === 0 && res.remaining === 0
        ? t('link.done.already')
        : res.delivered > 0
        ? t('link.done.delivered', { flicks: tn('count.flicks', res.delivered) })
        : res.remaining === 0 ? t('link.done.none') : undefined;
      // On a phone the next step is back in the chat app, not sending from this site.
      const back = backToChatUrl(platform);
      const next = !isMobile()
        ? navLink('/send', t('claim.ctaOwn'), 'btn btn-secondary')
        : back ? extLink(back, t('claim.backTo', { platform: platformLabel(platform) }), 'btn btn-secondary') : null;
      mount(
        root,
        h('div', { class: 'result' },
          celebrate(),
          pageHead(t('link.done.title'), lead, t('link.done.eyebrow')),
          card(
            h('p', null, t('link.done.to'), ' ', addr(destination, true)),
            res.delivered > 0 ? h('p', null, h('strong', null, t('claim.done.next', { network: cfg().chainName }))) : null,
            res.remaining === null
              ? notice('info', h('p', null, t('link.done.unknown')))
              : res.remaining > 0
              ? notice('info', h('p', null, tn(res.remainingCapped ? 'link.done.remaining' : 'link.done.onTheWay', res.remaining)))
              : null,
            h('p', null, t('link.done.future')),
            res.txHash ? txLine(res.txHash) : null,
          ),
          next ? h('div', { class: 'btn-row' }, next) : null),
      );
      focusTitle();
    } catch (e) {
      if (signal.aborted) return status.clear();
      if (e instanceof ServerError && (e.code === 'link_code_required' || e.code === 'link_code_wrong')) {
        codePanel.hidden = false;
        digits.value = '';
        btn.textContent = t('link.codeCTA');
        if (e.code === 'link_code_wrong') status.set('error', t('server.err.codeWrong'));
        else status.clear();
        digits.focus();
      } else {
        clearVerification();
        status.set('error', errorText(e), errorExtra(e));
      }
      sync();
    } finally {
      verifying = undefined;
    }
  }));

  mount(
    root,
    pageHead(t('link.title'), t('link.lead')),
    card(h('h2', { class: 'card-title' }, t('link.whereTitle')), picker, onboard),
    card(
      h('div', { class: 'consent' },
        h('p', { class: 'consent-text', id: 'link-consent-text' }, h('strong', null, t('link.consentTitle')), ' ', t('link.consentText', { platform: platformLabel(platform) })),
        h('label', { class: 'check-label', for: 'link-consent' }, consent, h('span', null, t('link.consentCheck')))),
      challenge,
      codePanel,
      btn,
      why.el,
      status.el,
    ),
    h('p', { class: 'fine-print' }, t('link.finePrint')),
  );
  return root;
}

/** Change-address flow: the currently bound wallet calls Rebind(handle, newAddr) with Adena. */
async function loadRebind(ctx: PageCtx, root: HTMLElement, handle: string): Promise<void> {
  let binding: Binding | null;
  try {
    binding = await bindingOf(cfg(), handle);
  } catch (e) {
    if (ctx.signal.aborted) return;
    mount(root, pageHead(t('link.rebind.title')), card(h('p', { role: 'alert' }, errorText(e)), button(t('common.retry'), () => void loadRebind(ctx, root, handle), 'btn btn-secondary')));
    return;
  }
  if (ctx.signal.aborted) return;
  if (!binding) {
    mount(root, pageHead(t('link.rebind.title'), t('link.rebind.notBound')));
    return;
  }
  const current = binding.address;
  if (isMobile()) {
    // Rebind is signed by the currently bound wallet in Adena, a desktop extension.
    mount(
      root,
      pageHead(t('link.rebind.title'), t('link.rebind.lead', { platform: platformOf(handle) })),
      card(h('p', null, t('link.rebind.current'), ' ', addr(current, true))),
      card(notice('info', h('p', null, t('link.rebind.mobile')),
        shareOrCopyButton({ title: 'Flick', url: () => location.href }, t('common.sendPage'), 'btn btn-secondary'))),
    );
    return;
  }
  const status = statusBox();
  const walletWarn = h('div');
  const input = h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'g1…', class: 'input mono' });
  const f = field({ label: t('picker.pasteLabel'), input, id: fieldId('newaddr'), hint: t('picker.pasteHint') });
  const checked = h('input', { type: 'checkbox', class: 'checkbox' });
  const confirmWrap = h('div', { class: 'confirm-addr', hidden: true },
    h('p', { class: 'warn-text' }, t('picker.doubleCheck')),
    h('label', { class: 'check-label' }, checked, h('span', null, t('picker.iChecked'))));
  const btn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block', disabled: true }, t('link.rebind.cta'));
  const why = disabledHint(btn);
  let next: string | null = null;
  const sync = () => {
    const v = input.value.trim();
    next = v ? normalizeAddress(v) : null;
    f.setError(v && !next ? t('picker.invalid') : next === current ? t('link.rebind.same') : null);
    confirmWrap.hidden = !next || next === current;
    const a = walletState.account;
    const rightWallet = !a || a.address === current;
    mount(walletWarn, rightWallet ? null : h('div', { class: 'status status-warn', role: 'alert' }, h('div', { class: 'status-body' }, h('p', null, t('link.rebind.wrongWallet')))));
    btn.disabled = !(next && next !== current && checked.checked && rightWallet);
    why.update(!next || next === current ? t('common.pickAddressFirst') : !checked.checked ? t('common.tickConsentFirst') : null);
  };
  input.addEventListener('input', () => {
    checked.checked = false;
    sync();
  });
  checked.addEventListener('change', sync);
  onWalletChange(sync, ctx.signal);

  btn.addEventListener('click', () => void busy(btn, async () => {
    if (!next || !checked.checked) return;
    const destination = next;
    status.clear();
    try {
      status.set('busy', t('send.st.connecting'));
      const a = await requireAccount();
      if (ctx.signal.aborted) return;
      if (next !== destination || !checked.checked) {
        status.set('warn', t('common.destinationChanged'));
        return;
      }
      if (a.address !== current) {
        status.set('error', t('link.rebind.wrongWallet'));
        return;
      }
      status.set('busy', t('send.st.approve'));
      const tx = await wallet().call(a.address, 'Rebind', [handle, destination], 0n, ctx.signal,
        () => next === destination && checked.checked);
      if (ctx.signal.aborted) return;
      const updated = await confirmedEvent(cfg(), tx, 'Rebound', { handle, address: destination }) ||
        (await bindingOf(cfg(), handle).catch(() => null))?.address === destination;
      if (ctx.signal.aborted) return;
      if (!updated) {
        mount(root, tx.hash ? pageHead(t('confirm.done.submitted'), t('common.unconfirmed'))
          : pageHead(t('common.unknownTitle'), t('common.replyLost')), tx.hash ? card(txLine(tx.hash)) : null);
        focusTitle();
        return;
      }
      mount(root, h('div', { class: 'result' },
        celebrate(),
        pageHead(t('link.rebind.done.title'), t('link.rebind.done.lead'), t('link.done.eyebrow')),
        card(h('p', null, t('link.done.to'), ' ', addr(destination, true)), tx.hash ? txLine(tx.hash) : null)));
      focusTitle();
    } catch (e) {
      status.set('error', errorText(e), errorExtra(e));
    }
  }));

  mount(
    root,
    pageHead(t('link.rebind.title'), t('link.rebind.lead', { platform: platformOf(handle) })),
    card(h('p', null, t('link.rebind.current'), ' ', addr(current, true))),
    card(h('h2', { class: 'card-title' }, t('link.rebind.step1')), walletPanel(ctx.signal), walletWarn),
    card(h('h2', { class: 'card-title' }, t('link.rebind.step2')), f.el, confirmWrap, btn, why.el, status.el),
  );
  sync();
}
