import QRCode from 'qrcode';
import { connectWallet, cfg, disconnectWallet, onWalletChange, refreshAccount, silentRefresh, wallet, walletState } from '../env';
import { t, type Key } from '../i18n';
import { normalizeAddress, shortAddress } from '../lib/bech32';
import { explorerTxLink, telegramGroupUrl } from '../lib/config';
import { RpcError } from '../lib/rpc';
import { ServerError, serverErrorKey } from '../lib/server';
import { amountChoices, formatGnot, formatGnotInput } from '../lib/ugnot';
import { isMobile, memoProblem, nowSeconds } from '../lib/util';
import { WalletError, waitForProvider } from '../lib/wallet';
import { h, mount, svg, type Child } from './dom';

export const ADENA_URL = 'https://www.adena.app';

/* ---------- brand ---------- */

/** The Flick mark: a coin in flight with motion lines. */
export function logoMark(size = 32, decorative = true): SVGElement {
  return svg(
    'svg',
    {
      viewBox: '0 0 64 64',
      width: size,
      height: size,
      class: 'logo-mark',
      'aria-hidden': decorative ? 'true' : undefined,
      role: decorative ? undefined : 'img',
      focusable: 'false',
    },
    svg('path', { d: 'M6 26h14M3 34h15M8 42h11', class: 'logo-lines', 'stroke-linecap': 'round', 'stroke-width': '4' }),
    svg('circle', { cx: '40', cy: '32', r: '20', class: 'logo-coin' }),
    svg('circle', { cx: '40', cy: '32', r: '14', class: 'logo-coin-inner', 'stroke-width': '3', fill: 'none' }),
    svg('path', { d: 'M36 24h10M36 24v16M36 32h8', class: 'logo-f', 'stroke-width': '4', 'stroke-linecap': 'round', fill: 'none' }),
  );
}

/* ---------- text helpers ---------- */

/** GNOT amount for display with grouping (1,234.5). */
export function fmt(ugnot: bigint): string {
  return formatGnot(ugnot, { group: true });
}

/** Decimal placeholder for amount inputs. */
export function amountPlaceholder(): string {
  return '0.00';
}

/**
 * GNOT amount without thousands grouping ("1000.5"), for amounts
 * shown next to an amount input: the input refuses "1,000" / "1.000" as
 * ambiguous, so the page must not write amounts that way itself.
 */
export function fmtPlain(ugnot: bigint): string {
  return formatGnot(ugnot);
}

export function gnot(ugnot: bigint, cls = 'amount', plain = false): HTMLElement {
  const value = plain ? fmtPlain(ugnot) : fmt(ugnot);
  const size = value.length > 11 ? ' amount-wide' : value.length > 5 ? ' amount-long' : '';
  return h('span', { class: cls + size }, value, h('span', { class: 'unit' }, ' GNOT'));
}

export function addr(a: string, full = false, cls = 'addr'): HTMLElement {
  return h('code', { class: cls, title: a, translate: 'no' }, full ? a : shortAddress(a));
}

export function formatDate(unix: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(unix * 1000));
}

/** HH:MM (for "12 minutes left (01:56)"). */
export function formatClock(unix: number): string {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' }).format(new Date(unix * 1000));
}

/**
 * "Valid until 12 Dec 2026, 14:05." — or, when less than an hour is left,
 * "12 minutes left (14:05)." so a short deadline is obvious.
 */
export function validUntilText(expires: number, now = nowSeconds()): string {
  const left = expires - now;
  if (left > 0 && left < 3600) {
    const n = Math.max(1, Math.ceil(left / 60));
    return n === 1 ? t('time.minuteLeft', { time: formatClock(expires) }) : t('time.minutesLeft', { n, time: formatClock(expires) });
  }
  return t('time.validUntil', { time: formatDate(expires) });
}

/** A duration rounded to its largest unit: "3 days", "5 hours", "42 minutes", "15 seconds". */
export function roundedDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const unit = (n: number, one: Key, many: Key) => t(n === 1 ? one : many, { n });
  if (s >= 86400 - 1800) return unit(Math.max(1, Math.round(s / 86400)), 'time.day', 'time.days');
  if (s >= 3600 - 30) return unit(Math.max(1, Math.round(s / 3600)), 'time.hour', 'time.hours');
  if (s >= 60) return unit(Math.round(s / 60), 'time.minute', 'time.minutes');
  return unit(s, 'time.second', 'time.seconds');
}

/** "6 days 3 hours", "42 minutes", "15 seconds" */
export function durationText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const hrs = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const unit = (n: number, one: Key, many: Key) => t(n === 1 ? one : many, { n });
  if (d > 0) return hrs > 0 ? `${unit(d, 'time.day', 'time.days')} ${unit(hrs, 'time.hour', 'time.hours')}` : unit(d, 'time.day', 'time.days');
  if (hrs > 0) return m > 0 ? `${unit(hrs, 'time.hour', 'time.hours')} ${unit(m, 'time.minute', 'time.minutes')}` : unit(hrs, 'time.hour', 'time.hours');
  if (m > 0) return unit(m, 'time.minute', 'time.minutes');
  return unit(s, 'time.second', 'time.seconds');
}

/**
 * Live countdown; stops when the signal aborts. Short form ("in 2 days 23 hours")
 * for use after an "Expires" label, long form ("expires in …") when standalone.
 */
export function countdown(expires: number, signal: AbortSignal, long = false, oneUnit = false): HTMLElement {
  const el = h('span', { class: 'countdown' });
  const dur = oneUnit ? roundedDuration : durationText;
  const tick = () => {
    const left = expires - nowSeconds();
    el.textContent = left > 0
      ? t(long ? 'time.expiresInLong' : 'time.expiresIn', { d: dur(left) })
      : t(long ? 'time.expiredAgoLong' : 'time.expiredAgo', { d: dur(-left) });
    el.classList.toggle('is-expired', left <= 0);
  };
  tick();
  const id = setInterval(tick, 1000);
  signal.addEventListener('abort', () => clearInterval(id));
  return el;
}

/**
 * For use after an "Expires" label: live "14 minutes left (01:54)" under an
 * hour, else the date. Stops when `signal` aborts.
 */
export function liveValidity(expires: number, signal: AbortSignal, onExpired?: () => void): HTMLElement {
  const el = h('span', { class: 'countdown' });
  const tick = () => {
    const left = expires - nowSeconds();
    if (left <= 0) onExpired?.();
    el.textContent = left <= 0
      ? t('time.expiredAgo', { d: roundedDuration(-left) })
      : left < 3600 ? validUntilText(expires).replace(/\.$/, '') : formatDate(expires);
    el.classList.toggle('is-expired', left <= 0);
  };
  tick();
  const id = setInterval(tick, 1000);
  signal.addEventListener('abort', () => clearInterval(id));
  return el;
}

/* ---------- layout ---------- */

export function pageHead(title: string, lead?: Child, eyebrow?: string): HTMLElement {
  return h(
    'header',
    { class: 'page-head' },
    eyebrow ? h('p', { class: 'eyebrow' }, eyebrow) : null,
    h('h1', { tabindex: '-1', id: 'page-title' }, title),
    lead ? h('p', { class: 'lead' }, lead) : null,
  );
}

/**
 * After a view swap (e.g. a success screen), go to the top and move focus to
 * the page title, so the outcome is what people see first (not hidden under
 * the sticky header).
 */
export function focusTitle(): void {
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  const title = document.getElementById('page-title');
  // The new view is a new "page" for the tab title too (WCAG 2.4.2).
  const text = title?.textContent?.trim();
  if (text) document.title = `${text} · Flick`;
  title?.focus({ preventScroll: true });
}

export function card(...children: Child[]): HTMLElement {
  return h('section', { class: 'card' }, ...children);
}

/**
 * A translated sentence with one placeholder replaced by an element, e.g.
 * "You can cancel it anytime in {mine}." with a link to /mine.
 */
export function withLink(text: string, name: string, node: Node): Child[] {
  const i = text.indexOf(`{${name}}`);
  if (i < 0) return [text, ' ', node];
  return [text.slice(0, i), node, text.slice(i + name.length + 2)];
}

export function extLink(href: string, text: Child, cls?: string): HTMLAnchorElement {
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer', class: cls }, text, h('span', { class: 'sr-only' }, ` (${t('common.newTab')})`));
}

export function navLink(href: string, text: Child, cls?: string): HTMLAnchorElement {
  return h('a', { href, 'data-nav': '', class: cls }, text);
}

/* ---------- status / live region ---------- */

export type StatusKind = 'info' | 'success' | 'error' | 'warn' | 'busy';

export interface StatusBox {
  el: HTMLElement;
  set(kind: StatusKind, message: Child, extra?: Child): void;
  clear(): void;
}

/**
 * Live regions for progress and errors. Two persistent regions (polite status,
 * assertive alert) exist from the start and only their text changes: a region
 * whose role flips while its content is inserted is often not announced.
 */
export function statusBox(): StatusBox {
  const polite = h('div', { class: 'status', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const alert = h('div', { class: 'status', role: 'alert', 'aria-atomic': 'true' });
  const el = h('div', { class: 'status-wrap', id: fieldId('status') }, polite, alert);
  const reset = (r: HTMLElement) => {
    r.className = 'status';
    r.replaceChildren();
  };
  return {
    el,
    set(kind, message, extra) {
      const target = kind === 'error' ? alert : polite;
      reset(kind === 'error' ? polite : alert);
      target.className = `status status-${kind}`;
      mount(target, kind === 'busy' ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null, h('div', { class: 'status-body' }, h('p', null, message), extra ?? null));
    },
    clear() {
      reset(polite);
      reset(alert);
    },
  };
}

/* ---------- screen-reader announcements ---------- */

let announcer: HTMLElement | null = null;

/** Creates the page-wide polite live region (call once at start-up, before anything is announced). */
export function initAnnouncer(): HTMLElement {
  if (!announcer || !announcer.isConnected) {
    announcer = h('div', { class: 'sr-only', id: 'sr-announcer', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    document.body.appendChild(announcer);
  }
  return announcer;
}

/** Says `msg` to screen readers once (for short confirmations such as "Copied!"). */
export function announce(msg: string): void {
  const el = initAnnouncer();
  el.textContent = '';
  // A fresh text node after a tick, so the same message twice is announced twice.
  setTimeout(() => {
    el.textContent = msg;
  }, 60);
}

/** Turns any error into a friendly, translated sentence. */
export function errorText(e: unknown): string {
  if (e instanceof WalletError) {
    switch (e.kind) {
      case 'notInstalled':
        return t('wallet.err.notInstalled');
      case 'locked':
        return t('wallet.err.locked');
      case 'rejected':
        return t('wallet.err.rejected');
      case 'wrongNetwork':
        return t('wallet.err.wrongNetwork', { chain: cfg().chainName });
      case 'unknownNetwork':
        return t('wallet.err.unknownNetwork', { chain: cfg().chainName });
      case 'insufficientFunds':
        return t('wallet.err.insufficient');
      case 'pendingPopup':
        return t('wallet.err.pendingPopup');
      case 'noAccount':
        return t('wallet.err.noAccount');
      case 'notConnected':
        return t('wallet.err.notConnected');
      case 'txFailed':
        return e.detail ? t('wallet.err.txFailedWhy', { why: e.detail }) : t('wallet.err.txFailed');
      case 'feeTooHigh':
        return t('wallet.err.feeTooHigh', { fee: /^\d+$/.test(e.detail) ? fmt(BigInt(e.detail)) : e.detail });
      case 'reviewChanged':
        return t('wallet.err.reviewChanged');
      case 'accountChanged':
        return t('wallet.err.accountChanged');
      default:
        return t('wallet.err.unexpected', { why: e.detail || e.message });
    }
  }
  if (e instanceof ServerError) {
    // Known codes are always translated; the server's English text is only a fallback.
    const key = serverErrorKey(e);
    if (key) return t(key);
    return t('server.err.generic', { why: e.message });
  }
  if (e instanceof RpcError) {
    return e.kind === 'network' ? t('rpc.err.network') : t('rpc.err.query', { why: e.message });
  }
  return t('common.unexpected', { why: e instanceof Error ? e.message : String(e) });
}

/** Extra help under an error: the Adena install link when the extension is missing. */
export function errorExtra(e: unknown): HTMLElement | null {
  return e instanceof WalletError && e.kind === 'notInstalled' ? adenaInstallHelp() : null;
}

/** Message for a memo the realm would reject, or null. */
export function memoError(s: string, max = 140): string | null {
  switch (memoProblem(s, max)) {
    case 'encoding':
      return t('send.err.noteEncoding');
    case 'long':
      return t('send.err.noteLong');
    case 'control':
      return t('send.err.noteChars');
    case 'invisible':
      return t('send.err.noteInvisible');
    default:
      return null;
  }
}

/* ---------- buttons ---------- */

export function button(label: Child, onClick: (ev: MouseEvent) => void, cls = 'btn', attrs: Record<string, unknown> = {}): HTMLButtonElement {
  return h('button', { type: 'button', class: cls, onClick, ...attrs }, label);
}

/**
 * A short line under a primary button that says why it is disabled
 * ("Choose an address above first."). `update(reason)` shows it (null hides it).
 */
export function disabledHint(btn: HTMLButtonElement): { el: HTMLElement; update(reason: string | null): void } {
  const el = h('p', { class: 'btn-hint', id: fieldId('why'), hidden: true });
  btn.setAttribute('aria-describedby', el.id);
  return {
    el,
    update(reason) {
      el.textContent = reason ?? '';
      el.hidden = !reason;
    },
  };
}

/**
 * Runs an async action with the button marked busy. The button stays focusable
 * (`aria-disabled`, not `disabled`: disabling the focused button would drop
 * keyboard focus to the top of the page for the whole wait); a second
 * activation while busy is ignored. Resolves to undefined when ignored.
 */
export async function busy<T>(btn: HTMLButtonElement, fn: () => Promise<T>): Promise<T | undefined> {
  if (isBusy(btn)) return undefined;
  const hadFocus = document.activeElement === btn;
  btn.setAttribute('aria-disabled', 'true');
  btn.setAttribute('aria-busy', 'true');
  btn.classList.add('is-busy');
  try {
    return await fn();
  } finally {
    btn.removeAttribute('aria-disabled');
    btn.removeAttribute('aria-busy');
    btn.classList.remove('is-busy');
    // The view may have changed under the button (e.g. a re-render): give focus back if it was lost.
    if (hadFocus && focusLost() && btn.isConnected && !btn.hidden && !btn.disabled) btn.focus({ preventScroll: true });
  }
}

/** True while `busy()` runs an action for this button. */
export function isBusy(btn: HTMLButtonElement): boolean {
  return btn.getAttribute('aria-busy') === 'true';
}

/** True when keyboard focus has fallen back to the page itself (e.g. its control was disabled or removed). */
export function focusLost(): boolean {
  const a = document.activeElement;
  return !a || a === document.body || a === document.documentElement;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for browsers without async clipboard (or http on LAN).
    const ta = h('textarea', { class: 'sr-only', readonly: true, 'aria-hidden': 'true' });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

export function copyButton(text: string | (() => string), label = t('common.copy'), cls = 'btn btn-secondary'): HTMLButtonElement {
  const lbl = h('span', null, label);
  const btn = button(lbl, async () => {
    const ok = await copyText(typeof text === 'function' ? text() : text);
    lbl.textContent = ok ? t('common.copied') : t('common.copyFailed');
    announce(lbl.textContent);
    btn.classList.toggle('is-done', ok);
    setTimeout(() => {
      lbl.textContent = label;
      btn.classList.remove('is-done');
    }, 1800);
  }, cls);
  return btn;
}

export function shareButton(data: { title: string; text: string; url: string }): HTMLButtonElement | null {
  if (typeof navigator.share !== 'function') return null;
  return button(t('common.share'), () => {
    navigator.share(data).catch(() => {
      /* user dismissed */
    });
  }, 'btn btn-secondary');
}

/**
 * Shares `url` with the device's own share sheet (Web Share API) or, where
 * that is unavailable, copies it. Nothing is sent anywhere else.
 */
export function shareOrCopyButton(data: { title: string; text?: string; url: string | (() => string) }, label: string, cls = 'btn btn-secondary'): HTMLButtonElement {
  const lbl = h('span', null, label);
  const btn = button(lbl, async () => {
    const url = typeof data.url === 'function' ? data.url() : data.url;
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: data.title, text: data.text, url });
        return;
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return; // user dismissed
        /* share failed: fall back to copying */
      }
    }
    const ok = await copyText(url);
    lbl.textContent = ok ? t('common.copied') : t('common.copyFailed');
    announce(lbl.textContent);
    btn.classList.toggle('is-done', ok);
    setTimeout(() => {
      lbl.textContent = label;
      btn.classList.remove('is-done');
    }, 1800);
  }, cls);
  return btn;
}

/**
 * Three-step help for people with no wallet at all. Flick never creates wallets.
 * `expires`: when the GNOT stops waiting (claim page); 'link': the /link page,
 * whose token is short-lived, so step 3 says to ask the bot for a fresh link.
 */
export function onboardingBox(expires: number | null | 'link'): HTMLElement {
  const mobileLink = expires === 'link' && isMobile();
  const step3 = expires === 'link' ? t(mobileLink ? 'onboard.step3LinkMobile' : 'onboard.step3Link') : expires ? t('onboard.step3', { date: formatDate(expires) }) : t('onboard.step3NoDate');
  return h(
    'div',
    { class: 'note note-onboard' },
    h('p', null, h('strong', null, t('onboard.title'))),
    h('ol', { class: 'onboard-steps' },
      h('li', null, t(mobileLink ? 'onboard.step1Mobile' : 'onboard.step1'), ' ', extLink(ADENA_URL, 'adena.app', 'inline-link')),
      h('li', null, t('onboard.step2')),
      h('li', null, step3)),
    h('p', { class: 'help' }, t('onboard.never')),
  );
}

/** "Add Flick to your Discord server / Telegram group" links (empty when not configured). */
export function communityLinks(cls: string): HTMLElement[] {
  const c = cfg();
  const out: HTMLElement[] = [];
  if (c.discordInviteUrl) out.push(extLink(c.discordInviteUrl, t('common.addDiscord'), cls));
  const tg = telegramGroupUrl(c);
  if (tg) out.push(extLink(tg, t('common.addTelegram'), cls));
  return out;
}

/** A small info/warn box. */
export function notice(kind: 'info' | 'warn', ...children: Child[]): HTMLElement {
  return h('div', { class: `status status-${kind} notice`, role: 'note' }, h('div', { class: 'status-body' }, ...children));
}

/* ---------- QR ---------- */

/** Renders a QR code locally as SVG (no network, no innerHTML). */
export function qrCode(text: string, label: string): SVGElement {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const data = qr.modules.data;
  const margin = 2;
  let d = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (data[y * size + x]) d += `M${x + margin} ${y + margin}h1v1h-1z`;
    }
  }
  const total = size + margin * 2;
  return svg(
    'svg',
    { viewBox: `0 0 ${total} ${total}`, class: 'qr', role: 'img', 'aria-label': label, 'shape-rendering': 'crispEdges' },
    svg('rect', { width: total, height: total, class: 'qr-bg' }),
    svg('path', { d, class: 'qr-fg' }),
  );
}

/* ---------- forms ---------- */

/** Adds `id` to the element's aria-describedby list (once). */
export function addDescribedBy(el: Element, id: string): void {
  const ids = (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
  if (!ids.includes(id)) ids.push(id);
  el.setAttribute('aria-describedby', ids.join(' '));
}

/**
 * One row of a fee breakdown (`<div><dt><dd>` inside a `<dl>`), with an optional
 * small explanation as a second `<dd>` (a `<p>` directly in a `<dl>` is invalid).
 */
export function bdRow(label: string, value: HTMLElement | string, cls = '', note?: string): HTMLElement {
  return h('div', { class: `bd-row ${cls}` }, h('dt', null, label), h('dd', null, value), note ? h('dd', { class: 'bd-note' }, note) : null);
}

let fieldSeq = 0;
export function fieldId(prefix: string): string {
  fieldSeq += 1;
  return `${prefix}-${fieldSeq}`;
}

export function field(opts: {
  label: string;
  input: HTMLElement;
  /** The focusable control when `input` is a wrapper around it. */
  control?: HTMLElement;
  hint?: Child;
  id: string;
  extra?: Child;
}): {
  el: HTMLElement;
  setError(msg: string | null): void;
} {
  const errId = `${opts.id}-err`;
  const hintId = `${opts.id}-hint`;
  const err = h('p', { class: 'field-error', id: errId, 'aria-live': 'polite' });
  const control = opts.control ?? opts.input;
  control.setAttribute('id', opts.id);
  const describedBy = [opts.hint ? hintId : '', errId].filter(Boolean).join(' ');
  control.setAttribute('aria-describedby', describedBy);
  const el = h(
    'div',
    { class: 'field' },
    h('label', { for: opts.id, class: 'field-label' }, opts.label),
    opts.input,
    opts.hint ? h('p', { class: 'field-hint', id: hintId }, opts.hint) : null,
    opts.extra ?? null,
    err,
  );
  return {
    el,
    setError(msg) {
      // Rewrite only on a change: the error is a live region, and the same text again is re-announced.
      if (err.textContent !== (msg ?? '')) err.textContent = msg ?? '';
      if (msg) control.setAttribute('aria-invalid', 'true');
      else control.removeAttribute('aria-invalid');
    },
  };
}

/** Only user-editable inputs can resolve ambiguity. Fixed payment links stay strict. */
export function amountEntry(opts: Parameters<typeof field>[0] & {
  control: HTMLInputElement;
  maxAmount?: () => bigint | undefined;
}) {
  const input = opts.control;
  const prompt = h('div', { class: 'amount-choice', hidden: true, role: 'group', 'aria-label': t('amount.choose') });
  const base = field({ ...opts, extra: [prompt, opts.extra] });
  const question = h('p', { class: 'field-label', id: fieldId('which-amount'), 'aria-live': 'polite' });
  prompt.append(question);
  addDescribedBy(input, question.id);
  let previous = '';
  function refresh() {
    const source = input.value;
    const max = opts.maxAmount?.();
    const key = `${source}:${max}`;
    if (key === previous) return;
    previous = key;
    const amounts = amountChoices(source);
    prompt.hidden = !amounts;
    if (!amounts) {
      question.textContent = '';
      prompt.replaceChildren(question);
      return;
    }
    question.textContent = t('amount.choose');
    const choices = amounts.map((value, index) => {
      const over = max !== undefined && value > max;
      return button([
        h('span', null, `${fmt(value)} GNOT`),
        h('small', null, over ? t('amount.overMax', { max: fmtPlain(max) }) :
          t(index === 0 ? 'amount.decimal' : 'amount.grouping')),
      ], () => {
        if (input.value !== source) return;
        input.value = formatGnotInput(value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }, 'amount-option', { disabled: over });
    });
    prompt.replaceChildren(question, h('div', { class: 'amount-options' }, ...choices));
  }
  input.addEventListener('input', () => {
    base.setError(null);
    refresh();
  });
  refresh();
  return {
    el: base.el,
    setError(message: string | null) {
      refresh();
      base.setError(prompt.hidden ? message : null);
    },
  };
}

/* ---------- wallet panel (senders) ---------- */

/**
 * Shows the Adena connection state for pages that send a transaction:
 * connect button, account and balance, wrong-network switch.
 */
export function walletPanel(signal: AbortSignal): HTMLElement {
  const el = h('div', { class: 'wallet-panel' });
  const status = statusBox();
  /** Address last shown, so a new connection is announced once (not every balance refresh). */
  let shown: string | null = walletState.account?.address ?? null;
  /** No Adena extension in this browser: say so up front, with the install link. */
  let missing = false;

  const render = () => {
    const a = walletState.account;
    if (!a) {
      shown = null;
      const connect = button([logoAdena(), t('wallet.connect')], () =>
        busy(connect, async () => {
          status.clear();
          try {
            await connectWallet();
          } catch (e) {
            if (e instanceof WalletError && e.kind === 'notInstalled') {
              status.set('warn', t('wallet.notInstalled'), adenaInstallHelp());
            } else status.set('error', errorText(e));
          }
        }),
      'btn btn-wallet');
      mount(
        el,
        h('div', { class: 'wallet-row' }, h('span', { class: 'wallet-label' }, t(missing ? 'wallet.notInstalled' : 'wallet.notConnected')), connect),
        missing ? adenaInstallHelp() : null,
        status.el,
      );
      return;
    }
    if (shown !== a.address) announce(`${t('wallet.connectedAs')} ${shortAddress(a.address)}`);
    shown = a.address;
    const wrong = a.chainId !== cfg().chainId;
    const disconnect = button(t('wallet.disconnect'), () => disconnectWallet(), 'btn-link');
    mount(
      el,
      h(
        'div',
        { class: 'wallet-row' },
        h('span', { class: 'wallet-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'wallet-label' }, t('wallet.connectedAs'), ' ', addr(a.address)),
        h('span', { class: 'wallet-balance' }, t('wallet.balance'), ' ', gnot(a.balance, 'amount', true)),
        disconnect,
      ),
      wrong
        ? h(
            'div',
            { class: 'status status-warn', role: 'alert' },
            h('div', { class: 'status-body' },
              h('p', null, t('wallet.wrongNetwork', { have: a.chainId, want: cfg().chainId })),
              switchButton(status)),
          )
        : null,
      status.el,
    );
  };
  render();
  onWalletChange(render, signal);
  // Pick up an existing connection silently (no pop-up if already approved).
  if (!walletState.account) {
    void (async () => {
      const p = await waitForProvider(800);
      if (signal.aborted) return;
      if (p) await silentRefresh();
      else if (!walletState.account) {
        missing = true;
        render();
      }
    })();
  }
  return el;
}

function switchButton(status: StatusBox): HTMLButtonElement {
  const b = button(t('wallet.switch', { chain: cfg().chainName }), () =>
    busy(b, async () => {
      try {
        await wallet().switchNetwork();
        await refreshAccount();
      } catch (e) {
        status.set('error', errorText(e));
      }
    }),
  'btn btn-small');
  return b;
}

function logoAdena(): HTMLElement {
  return h('span', { class: 'adena-dot', 'aria-hidden': 'true' });
}

export function adenaInstallHelp(): HTMLElement {
  return h(
    'p',
    { class: 'help' },
    t('wallet.installHelp'),
    ' ',
    extLink(ADENA_URL, t('wallet.getAdena'), 'inline-link'),
  );
}

/** Ensures a connected account on the right network before a transaction. */
export async function requireAccount(): Promise<{ address: string; balance: bigint }> {
  let a = walletState.account;
  if (!a) a = await connectWallet();
  if (a.chainId !== cfg().chainId) {
    await wallet().switchNetwork();
    a = (await refreshAccount()) ?? a;
    if (a.chainId !== cfg().chainId) throw new WalletError('wrongNetwork');
  }
  return a;
}

/* ---------- address picker (recipients) ---------- */

export interface AddressPickerOpts {
  signal: AbortSignal;
  /** Require ticking "I double-checked" for pasted addresses (claims). */
  confirmPaste: boolean;
  /**
   * `needsTick`: a valid address is pasted but the "I checked it" box is not
   * ticked yet (so the page can say what is missing).
   */
  onChange(address: string | null, needsTick?: boolean): void;
  /** Shown to phone users without a wallet: the full link to copy and the expiry. */
  mobileHelp?: { link: () => string; expires: number | null };
  purpose?: 'claim' | 'request' | 'link' | 'view';
  /** Called with the active tab whenever it changes (and once at start). */
  onModeChange?(mode: 'adena' | 'paste'): void;
  /**
   * The page shows its own "No wallet yet? Three steps" box when Adena is
   * missing: then keep the Adena tab's no-extension text short (no second
   * install box). Every picker starts on "Paste an address" when Adena is missing.
   */
  onboardingShown?: boolean;
  /** Receives controls for the page: point at what is missing when the form is submitted. */
  onReady?(api: AddressPickerApi): void;
  /** Stores the selected tab, pasted address and confirmation checkbox. */
  draft?: PickerDraft;
}

export interface PickerDraft {
  mode: 'adena' | 'paste' | null;
  address: string;
  ticked: boolean;
}

export function emptyPickerDraft(): PickerDraft {
  return { mode: null, address: '', ticked: false };
}

export interface AddressPickerApi {
  /**
   * Shows `msg` next to what is missing and moves focus there: the pasted
   * address field (error tied to the input), the "I checked it" box, or the
   * active tab. Returns true when the message was shown at the field itself.
   */
  showMissing(msg: string): boolean;
}

/**
 * Lets a recipient choose where funds go: connect Adena, or paste an existing
 * g1 address (works on phones; nothing to sign). The site never creates
 * wallets or keys for users.
 */
export function addressPicker(o: AddressPickerOpts): HTMLElement {
  const draft = o.draft;
  let mode: 'adena' | 'paste' = draft?.mode ?? (isMobile() ? 'paste' : 'adena');
  const root = h('div', { class: 'picker' });
  const body = h('div', { class: 'picker-body' });
  const status = statusBox();
  let chosen: string | null = null;
  const choose = (a: string | null, needsTick = false) => {
    chosen = a;
    o.onChange(a, needsTick);
  };

  const tabA = h('button', { type: 'button', role: 'tab', class: 'tab', id: fieldId('tab'), onClick: () => setMode('adena') }, logoAdena(), t('picker.adena'));
  const tabP = h('button', { type: 'button', role: 'tab', class: 'tab', id: fieldId('tab'), onClick: () => setMode('paste') }, t('picker.paste'));
  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': t('picker.label') }, tabA, tabP);
  tabs.addEventListener('keydown', (ev) => {
    const next = ev.key === 'ArrowRight' || ev.key === 'ArrowLeft'
      ? (mode === 'adena' ? 'paste' : 'adena')
      : ev.key === 'Home' ? 'adena' : ev.key === 'End' ? 'paste' : null;
    if (!next) return;
    if (next !== mode) setMode(next);
    (next === 'adena' ? tabA : tabP).focus();
    ev.preventDefault();
  });
  body.setAttribute('role', 'tabpanel');
  body.id = fieldId('tabpanel');
  tabA.setAttribute('aria-controls', body.id);
  tabP.setAttribute('aria-controls', body.id);

  const mobileNote = (): HTMLElement | null => {
    if (!o.mobileHelp || !isMobile()) return null;
    const exp = o.mobileHelp.expires;
    return h(
      'div',
      { class: 'note note-mobile' },
      h('p', null, exp ? t('picker.mobileNoWallet', { date: formatDate(exp) }) : t('picker.mobileNoWalletNoDate')),
      shareOrCopyButton({ title: 'Flick', url: o.mobileHelp.link }, t('picker.sendToMyself'), 'btn btn-secondary btn-small'),
      h('p', { class: 'note-sub' }, t('picker.sendToMyselfWarn')),
    );
  };

  const renderAdena = () => {
    const a = walletState.account;
    if (a) {
      choose(a.address);
      const wrong = a.chainId !== cfg().chainId && o.purpose !== 'claim' && o.purpose !== 'request' && o.purpose !== 'link';
      mount(
        body,
        h('p', { class: 'picked' }, h('span', { class: 'check', 'aria-hidden': 'true' }, '✓'), ' ', t(o.purpose === 'view' ? 'picker.viewing' : 'picker.using'), ' ', addr(a.address, true)),
        wrong ? h('p', { class: 'help' }, t('wallet.wrongNetwork', { have: a.chainId, want: cfg().chainId })) : null,
        o.purpose === 'view' ? null : h('p', { class: 'help' }, t('picker.adenaNoSign')),
      );
      return;
    }
    choose(null);
    const noAdena = () => o.onboardingShown
      ? h('p', { class: 'help' }, t('picker.noAdena'), ' ', t('picker.orPaste'))
      : h('div', { class: 'note' }, h('p', null, t('picker.noAdena')), adenaInstallHelp(), h('p', { class: 'help' }, t('picker.orPaste')));
    const connect = button([logoAdena(), t('wallet.connect')], () =>
      busy(connect, async () => {
        status.clear();
        try {
          await connectWallet();
        } catch (e) {
          if (e instanceof WalletError && e.kind === 'notInstalled') {
            mount(body, noAdena(), mobileNote());
          } else status.set('error', errorText(e));
        }
      }),
    'btn btn-wallet');
    mount(body, h('p', { class: 'help' }, t('picker.adenaHelp')), connect, mobileNote(), status.el);
    // No extension at all: show the paste / install fallback right away.
    void waitForProvider(800).then((p) => {
      if (!p && mode === 'adena' && !walletState.account && !o.signal.aborted && body.contains(connect)) {
        mount(body, noAdena(), mobileNote());
      }
    });
  };

  const input = h('input', {
    type: 'text',
    inputmode: 'text',
    autocomplete: 'off',
    autocapitalize: 'off',
    autocorrect: 'off',
    spellcheck: 'false',
    placeholder: 'g1…',
    class: 'input mono',
    value: draft?.address ?? '',
  });
  const confirmBox = h('input', { type: 'checkbox', class: 'checkbox', checked: !!draft?.ticked });
  const fid = fieldId('addr');
  const f = field({ label: t('picker.pasteLabel'), input, id: fid, hint: t('picker.pasteHint') });
  const validLine = h('p', { class: 'field-ok', id: `${fid}-ok`, hidden: true }, t('picker.valid'));
  addDescribedBy(input, validLine.id);
  /** The phone "No wallet yet?" box: hidden once a valid address is pasted (it only pushes the button down then). */
  let pasteNote: HTMLElement | null = null;
  const warnId = `${fid}-check`;
  confirmBox.setAttribute('aria-describedby', warnId);
  const confirmWrap = h(
    'div',
    { class: 'confirm-addr', hidden: true },
    h('p', { class: 'warn-text', id: warnId }, t('picker.doubleCheck')),
    h('label', { class: 'check-label' }, confirmBox, h('span', null, t('picker.iChecked'))),
  );
  /** The pasted address was valid at the last check (announce only the change). */
  let wasValid = false;
  /** Show "not a valid address" only once it can be judged: full length (40) or the field was left. */
  let judged = false;
  const evalPaste = () => {
    const v = input.value.trim();
    const n = v ? normalizeAddress(v) : null;
    // "✓ Valid" and the newly shown "I checked it" box would otherwise appear silently.
    if (n && !wasValid && document.activeElement === input) announce(o.confirmPaste ? `${t('picker.valid')} ${t('picker.doubleCheck')}` : t('picker.valid'));
    wasValid = !!n;
    validLine.hidden = !n;
    input.classList.toggle('is-valid', !!n);
    if (pasteNote) pasteNote.hidden = !!n;
    if (!v) {
      judged = false;
      f.setError(null);
      confirmWrap.hidden = true;
      choose(null);
      return;
    }
    if (!n) {
      if (v.length >= 40) judged = true;
      f.setError(judged ? t('picker.invalid') : null);
      confirmWrap.hidden = true;
      choose(null);
      return;
    }
    f.setError(null);
    if (o.confirmPaste) {
      confirmWrap.hidden = false;
      choose(confirmBox.checked ? n : null, !confirmBox.checked);
    } else {
      choose(n);
    }
  };
  const saveDraft = () => {
    if (!draft) return;
    draft.address = input.value;
    draft.ticked = confirmBox.checked;
  };
  input.addEventListener('input', () => {
    confirmBox.checked = false;
    saveDraft();
    evalPaste();
  });
  input.addEventListener('blur', () => {
    if (!input.value.trim()) return;
    judged = true;
    evalPaste();
  });
  confirmBox.addEventListener('change', () => {
    saveDraft();
    evalPaste();
  });

  const renderPaste = () => {
    // A restored draft (tab switch) is judged at once.
    if (input.value.trim()) judged = true;
    pasteNote = mobileNote();
    mount(body, f.el, validLine, o.confirmPaste ? confirmWrap : null, pasteNote);
    evalPaste();
  };

  const setMode = (m: 'adena' | 'paste') => {
    mode = m;
    // Only a switch (by the person, or to "Paste" without Adena) is remembered, not the starting tab.
    if (draft && started) draft.mode = m;
    tabA.setAttribute('aria-selected', String(m === 'adena'));
    tabP.setAttribute('aria-selected', String(m === 'paste'));
    tabA.tabIndex = m === 'adena' ? 0 : -1;
    tabP.tabIndex = m === 'paste' ? 0 : -1;
    body.setAttribute('aria-labelledby', (m === 'adena' ? tabA : tabP).id);
    o.onModeChange?.(m);
    if (m === 'adena') renderAdena();
    else renderPaste();
  };

  onWalletChange(() => {
    if (mode === 'adena') renderAdena();
  }, o.signal);
  // A tab restored from the draft was already chosen: don't switch it again.
  const restored = !!draft?.mode;
  let started = false;
  setMode(mode);
  started = true;
  // Desktop without Adena: start on "Paste an address" (unless the tabs were already used).
  if (mode === 'adena' && !restored) {
    let touched = false;
    tabs.addEventListener('click', () => { touched = true; }, { once: true });
    tabs.addEventListener('keydown', () => { touched = true; }, { once: true });
    void waitForProvider(800).then((p) => {
      if (!p && !touched && mode === 'adena' && !walletState.account && !o.signal.aborted) setMode('paste');
    });
  }
  void chosen;
  o.onReady?.({
    showMissing(msg) {
      if (mode === 'paste') {
        if (!confirmWrap.hidden && !confirmBox.checked) {
          confirmBox.focus();
          return false;
        }
        // An invalid address already has its own error: keep it (and show it now if it was still being typed).
        if (!input.value.trim()) f.setError(msg);
        else {
          judged = true;
          evalPaste();
        }
        input.focus();
        return true;
      }
      (mode === 'adena' ? tabA : tabP).focus();
      return false;
    },
  });
  mount(root, tabs, body);
  return root;
}

/* ---------- tx result ---------- */

export function txLine(hash: string): HTMLElement {
  const link = explorerTxLink(cfg(), hash);
  return h(
    'p',
    { class: 'tx-line' },
    t('common.tx'),
    ' ',
    link ? extLink(link, h('code', { class: 'hash' }, shortHash(hash))) : h('code', { class: 'hash', title: hash }, shortHash(hash)),
    ' ',
    copyButton(hash, t('common.copyHash'), 'btn-link'),
  );
}

function shortHash(h: string): string {
  return h.length > 16 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h;
}

/** Celebratory coin burst (purely decorative; hidden for reduced motion via CSS). */
export function celebrate(): HTMLElement {
  const coins = Array.from({ length: 7 }, (_, i) => h('span', { class: `burst-coin c${i}` }));
  return h('div', { class: 'burst', 'aria-hidden': 'true' }, coins);
}
