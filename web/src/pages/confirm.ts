import { cfg, wallet } from '../env';
import { t } from '../i18n';
import { DEPOSIT_ESTIMATE } from '../lib/fees';
import { currentGasFee, fallbackGasFee, gasWantedFor } from '../lib/gas';
import { bindingOf, getRealmConfig, intentStatus, type IntentStatus, type RealmConfig } from '../lib/realm';
import { getIntent, registerIntentSender, ServerError, type Intent } from '../lib/server';
import { isHandle, isIntentId, isMobile, memoOk, nowSeconds, sleep } from '../lib/util';
import { waitForProvider } from '../lib/wallet';
import { backToChatUrl } from './link';
import type { PageCtx } from '../router';
import {
  errorExtra,
  bdRow,
  focusTitle,
  addr,
  adenaInstallHelp,
  busy,
  button,
  card,
  celebrate,
  roundedDuration,
  errorText,
  extLink,
  fmt,
  gnot,
  liveValidity,
  navLink,
  notice,
  pageHead,
  requireAccount,
  shareOrCopyButton,
  statusBox,
  txLine,
  validUntilText,
  walletPanel,
} from '../ui/components';
import { h, mount } from '../ui/dom';

function platformName(p: string): string {
  switch (p.toLowerCase()) {
    case 'discord':
      return 'Discord';
    case 'telegram':
      return 'Telegram';
    case 'x':
      return 'X';
    default:
      return p || '?';
  }
}

/** Realm handle for an intent: "discord:123", built from the platform when the server sends a bare id. */
export function intentHandle(i: Pick<Intent, 'platform' | 'recipientHandle'>): string | null {
  if (isHandle(i.recipientHandle)) return i.recipientHandle;
  const h = `${i.platform.toLowerCase()}:${i.recipientHandle}`;
  return isHandle(h) ? h : null;
}

/**
 * Name to show for a chat user: "@username" only when the server provides a
 * real username; otherwise the display name exactly as given (never with an
 * added "@", which would make a display name look like a verified username).
 */
export function chatName(username: string, displayName: string, fallback: string): string {
  const u = stripControls(username).trim().replace(/^@/, '');
  if (u) return `@${u}`;
  return stripControls(displayName).trim() || fallback;
}

/** Bidi and invisible formatting characters: a display name could use them to mirror the amount next to it. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
export function stripControls(s: string): string {
  return s.replace(CONTROLS, '');
}
/** Shows such characters as visible \\u escapes (for the raw view of a rejected memo). */
export function escapeControls(s: string): string {
  return s.replace(CONTROLS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function displayName(i: Intent): string {
  return chatName(i.recipientUsername, i.recipientName, i.recipientHandle.replace(/^[a-z]+:/, ''));
}

/** Only a `pending` intent can still be confirmed (an empty status is treated as pending). */
export function intentClosed(status: string): boolean {
  const s = status.trim().toLowerCase();
  return s !== '' && s !== 'pending';
}

/**
 * The intent id of /confirm. It lives in the fragment (`/confirm#i=<id>`),
 * which browsers never send to a server, so it stays out of hosting/CDN logs;
 * `?i=` is still accepted for older links. `fromQuery` says where it came from.
 */
export function parseConfirmId(hash: string, search: string): { id: string; fromQuery: boolean } {
  const frag = new URLSearchParams(hash.replace(/^#/, '')).get('i');
  if (frag !== null) return { id: frag.trim().toLowerCase(), fromQuery: false };
  const query = new URLSearchParams(search.replace(/^\?/, '')).get('i');
  return { id: (query ?? '').trim().toLowerCase(), fromQuery: query !== null };
}

export default function confirm(ctx: PageCtx) {
  ctx.setTitle(t('confirm.title'));
  const { id, fromQuery } = parseConfirmId(ctx.url.hash, ctx.url.search);
  // Move a legacy ?i= id into the fragment (also what "share this page" copies).
  if (fromQuery && isIntentId(id)) history.replaceState(null, '', `/confirm#i=${id}`);
  const root = h('div', { class: 'page page-confirm' });
  if (!isIntentId(id)) {
    mount(root, pageHead(t('confirm.bad.title'), t('confirm.bad.text')));
    return root;
  }
  mount(root, pageHead(t('confirm.title')), card(h('div', { class: 'loading', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), t('confirm.loading'))));
  void load(ctx, root, id);
  return root;
}

async function load(ctx: PageCtx, root: HTMLElement, id: string): Promise<void> {
  let intent: Intent;
  try {
    intent = await getIntent(cfg(), id);
  } catch (e) {
    if (ctx.signal.aborted) return;
    // Unknown or expired confirmation (404 / 410): retrying can't help, the bot has to make a new one.
    if (e instanceof ServerError && (e.status === 404 || e.status === 410)) {
      mount(root, pageHead(t('confirm.title')), card(h('p', { role: 'alert' }, t('server.err.intentExpired'))));
      return;
    }
    mount(root, pageHead(t('confirm.title')), card(h('p', { role: 'alert' }, errorText(e)), button(t('common.retry'), () => void load(ctx, root, id), 'btn btn-secondary')));
    return;
  }
  if (ctx.signal.aborted) return;
  const handle = intentHandle(intent);
  if (!handle || intent.amount <= 0n) {
    mount(root, pageHead(t('confirm.bad.title'), t('confirm.bad.text')));
    return;
  }
  const [binding, rcEarly, initialGas, hasAdena] = await Promise.all([
    bindingOf(cfg(), handle).catch(() => undefined), // Only a failed read falls back to the API.
    getRealmConfig(cfg()).catch(() => null as RealmConfig | null),
    currentGasFee(cfg(), 'SendToHandle').catch(() => fallbackGasFee(cfg(), gasWantedFor(cfg(), 'SendToHandle'))),
    waitForProvider(800).then((p) => p !== null),
  ]);
  if (ctx.signal.aborted) return;
  const bound = binding === undefined ? intent.recipientBound : binding !== null;
  const boundAddress = binding === undefined ? intent.recipientAddress : binding?.address;
  const expired = () => intent.expiresAt !== null && intent.expiresAt * 1000 <= Date.now();
  const closed = expired() || intentClosed(intent.status);
  const matches = (record: IntentStatus, sender: string) =>
    record.sender === sender && record.handle === handle && record.amount === intent.amount &&
    (record.direct ? record.envelope === 0 : record.envelope > 0);
  const name = displayName(intent);
  const platform = platformName(intent.platform);
  const status = statusBox();
  const memoValid = memoOk(intent.memo, 140);
  const memo = memoValid ? intent.memo : '';

  const sendBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block', disabled: closed },
    t('confirm.cta', { amount: fmt(intent.amount), name }));

  sendBtn.addEventListener('click', () => void busy(sendBtn, async () => {
    status.clear();
    if (expired()) {
      status.set('error', t('confirm.closed'));
      return;
    }
    let account;
    try {
      status.set('busy', t('send.st.connecting'));
      account = await requireAccount();
    } catch (e) {
      status.set('error', errorText(e), errorExtra(e));
      return;
    }
    // Already sent from this wallet (e.g. page reloaded after approving)?
    try {
      const prev = await intentStatus(cfg(), account.address, id);
      if (prev) {
        if (!matches(prev, account.address)) {
          sendBtn.disabled = true;
          status.set('error', t('confirm.err.receipt'));
          return;
        }
        mount(root, doneView(intent, prev, null));
        return;
      }
    } catch {
      status.set('error', t('confirm.err.check'));
      return;
    }
    let fee: bigint;
    try {
      // Always attach the relay fee: it is refunded when delivered directly.
      const [rc, gas, current] = await Promise.all([
        getRealmConfig(cfg()), currentGasFee(cfg(), 'SendToHandle'), bindingOf(cfg(), handle),
      ]);
      if (ctx.signal.aborted) return;
      if ((current !== null) !== bound || current?.address !== boundAddress ||
          (current && binding && current.boundAt !== binding.boundAt)) {
        sendBtn.disabled = true;
        const review = button(t('confirm.reviewRecipient'), () =>
          ctx.navigate(location.pathname + location.search + location.hash, true), 'btn btn-secondary');
        status.set('warn', t('confirm.err.recipientChanged'), review);
        review.focus();
        return;
      }
      if (rc.paused) {
        status.set('error', t('send.paused'));
        return;
      }
      if (intent.amount < rc.minAmount || intent.amount > rc.maxAmount) {
        status.set('error', intent.amount < rc.minAmount
          ? t('send.err.min', { min: fmt(rc.minAmount) })
          : t('send.err.max', { max: fmt(rc.maxAmount) }));
        return;
      }
      fee = rc.minFee;
      if (fee !== shownFee || gas !== shownGas) {
        showBreakdown(fee, gas);
        status.set('warn', t('confirm.err.changed'));
        return;
      }
    } catch (e) {
      status.set('error', errorText(e), errorExtra(e));
      return;
    }
    if (expired()) {
      status.set('error', t('confirm.closed'));
      return;
    }
    // Register this wallet as the intent's sender before signing (set-once).
    try {
      status.set('busy', t('confirm.st.register'));
      await registerIntentSender(cfg(), id, account.address);
    } catch (e) {
      // sender_set (409) → “already used from another wallet”; other codes are translated by errorText.
      status.set('error', e instanceof ServerError && e.status === 409 && !e.code ? t('confirm.err.otherWallet') : errorText(e));
      return;
    }
    if (ctx.signal.aborted) return;
    if (expired()) {
      status.set('error', t('confirm.closed'));
      return;
    }
    status.set('busy', t('send.st.approve'));
    let tx;
    try {
      tx = await wallet().call(account.address, 'SendToHandle', [handle, fee.toString(), '0', id, memo], intent.amount + fee, ctx.signal, (networkFee) => {
        if (expired()) return false;
        if (networkFee === shownGas) return true;
        showBreakdown(fee, networkFee);
        return false;
      });
    } catch (e) {
      status.set('error', errorText(e), errorExtra(e));
      return;
    }
    status.set('busy', t('pay.st.confirming'));
    let st: IntentStatus | null = null;
    for (let i = 0; i < 10 && !ctx.signal.aborted; i++) {
      try {
        st = await intentStatus(cfg(), account.address, id);
        if (st) {
          if (!matches(st, account.address)) st = null;
          break;
        }
      } catch {
        /* retry */
      }
      await sleep(1500);
    }
    if (ctx.signal.aborted) return;
    mount(root, doneView(intent, st, tx.hash));
    focusTitle();
  }));

  const senderName = chatName(intent.senderUsername, intent.senderName, '');
  let shownFee = rcEarly?.minFee ?? null;
  let shownGas = initialGas;
  const row = bdRow;
  const breakdown = h('dl', { class: 'breakdown' });
  const showBreakdown = (fee: bigint | null, gasFee: bigint) => {
    shownFee = fee;
    shownGas = gasFee;
    mount(breakdown,
      row(t('confirm.bd.amount'), gnot(intent.amount)),
      row(t('confirm.bd.fee'), fee !== null ? gnot(fee) : '…', 'bd-sub', t('confirm.bd.feeNote')),
      // The exact fee attached: tm2 deducts all of it.
      row(t('confirm.bd.network'), gnot(gasFee), 'bd-sub'),
      // GNOT that waits for an unbound recipient also pays a small storage deposit (an estimate).
      bound ? null : row(t('send.bd.storage'), h('span', null, '≈ ', gnot(DEPOSIT_ESTIMATE)), 'bd-sub', t('send.bd.storageNote')),
      row(t('confirm.bd.total'), fee !== null
        ? h('span', null, bound ? '' : '≈ ', gnot(intent.amount + fee + gasFee + (bound ? 0n : DEPOSIT_ESTIMATE)))
        : '—', 'bd-total'));
  };
  showBreakdown(shownFee, shownGas);

  // Phones and browsers without Adena cannot send: offer to move the page to a computer.
  const canSend = hasAdena && !isMobile();
  const actionCard = canSend
    ? card(walletPanel(ctx.signal), breakdown, h('p', { class: 'help' }, bound ? t('confirm.feeBound') : t('confirm.feeUnbound', { name })), sendBtn, status.el)
    : card(
        breakdown,
        h('div', { class: 'note note-mobile' },
          h('p', null, intent.expiresAt ? t('confirm.mobile', { time: validUntilText(intent.expiresAt) }) : t('confirm.mobileNoTime')),
          shareOrCopyButton({ title: 'Flick', url: () => location.href }, t('common.sendPage'), 'btn btn-secondary')),
        isMobile() ? null : adenaInstallHelp());

  const closedNotice = () => h('div', { class: 'status status-warn', role: 'alert' },
    h('div', { class: 'status-body' }, h('p', null, t('confirm.closed'))));
  const closeIfIdle = () => {
    if (actionCard.isConnected && !sendBtn.hasAttribute('aria-busy')) actionCard.replaceWith(closedNotice());
  };
  mount(
    root,
    pageHead(t('confirm.heading', { amount: fmt(intent.amount), name, platform }), t('confirm.lead'), t('confirm.eyebrow', { platform })),
    h('section', { class: 'envelope', 'aria-label': t('confirm.summary') },
      h('div', { class: 'envelope-amount' }, gnot(intent.amount, 'amount amount-xl')),
      memo ? h('blockquote', { class: 'envelope-memo' }, h('p', null, memo)) : null,
      !memoValid && intent.memo
        ? notice('warn', h('p', null, t('confirm.memoInvalid')), h('p', null, h('code', { class: 'memo-raw' }, escapeControls(JSON.stringify(intent.memo)))))
        : null,
      h('dl', { class: 'envelope-meta' },
        h('div', null, h('dt', null, t('confirm.to')), h('dd', null, t('confirm.onPlatform', { name, platform }))),
        senderName ? h('div', null, h('dt', null, t('confirm.requestedBy')), h('dd', null, senderName)) : null,
        intent.expiresAt ? h('div', null, h('dt', null, t('confirm.validUntil')), h('dd', null, liveValidity(intent.expiresAt, ctx.signal, closeIfIdle))) : null)),
    h('div', { class: `status ${bound ? 'status-success' : 'status-info'}` },
      h('div', { class: 'status-body' },
        h('p', null, bound ? t('confirm.bound', { name }) : t('confirm.unbound', { name, platform })),
        bound && boundAddress
          ? h('p', { class: 'help' }, t('confirm.boundTo'), ' ', addr(boundAddress),
              binding ? ` · ${t('confirm.boundAgo', { d: roundedDuration(nowSeconds() - binding.boundAt) })}` : '')
          : null)),
    // New binding (first week): a large send may partly wait for the daily limit. Separate amber note.
    binding?.probation ? notice('warn', h('p', null, t('confirm.probation', { name }))) : null,
    closed ? closedNotice() : actionCard,
    h('p', { class: 'fine-print' }, t('confirm.finePrint')),
  );
}

function doneView(intent: Intent, st: IntentStatus | null, txHash: string | null): HTMLElement {

  const name = displayName(intent);
  const back = backToChatUrl(intent.platform);
  return h(
    'div',
    { class: 'result' },
    txHash && st ? celebrate() : null,
    st ? pageHead(t('confirm.done.title', { amount: fmt(st.amount), name }), t('confirm.done.lead'), t('confirm.done.eyebrow'))
      : txHash ? pageHead(t('confirm.done.submitted'), t('confirm.done.unverified'))
      : pageHead(t('common.unknownTitle'), t('common.replyLost')),
    card(
      st ? h('p', null, st.direct ? t('confirm.done.direct', { name }) : t('confirm.done.waiting', { name })) : null,
      txHash ? txLine(txHash) : null,
    ),
    h('div', { class: 'btn-row' },
      navLink('/mine', t('nav.mine'), 'btn btn-secondary'),
      back ? extLink(back, t('claim.backTo', { platform: platformName(intent.platform) }), 'btn btn-secondary') : null),
  );
}
