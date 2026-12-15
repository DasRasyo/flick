import { checkCancellation, settlement, type Fate } from '../lib/settlement';
import { costPreview } from '../ui/costs';
import { cfg, onWalletChange, wallet, walletState } from '../env';
import { t } from '../i18n';
import { gnowebRealmUrl } from '../lib/config';
import { claimUrl } from '../lib/linkkey';
import { envelopeOf, envelopesBy, type Envelope } from '../lib/realm';
import { onyxOrigin, wasOnyxSite } from '../lib/action-links';
import { autoForgettable, forgetAll, forgetRecord, recordsFor, upsertRecord, type LinkRecord } from '../lib/store';
import { toUgnot } from '../lib/ugnot';
import { nowSeconds } from '../lib/util';
import type { PageCtx } from '../router';
import {
  bdRow,
  errorExtra,
  addDescribedBy,
  addressPicker,
  fieldId,
  busy,
  button,
  card,
  copyButton,
  countdown,
  errorText,
  extLink,
  fmt,
  formatDate,
  gnot,
  navLink,
  pageHead,
  qrCode,
  requireAccount,
  statusBox,
  txLine,
  focusLost,
} from '../ui/components';
import { h, mount } from '../ui/dom';

/** Saved links listed per page on /mine. */
const LOCAL_PAGE = 50;
export default function mine(ctx: PageCtx) {
  ctx.setTitle(t('mine.title'));
  let viewing: string | null = null;
  let pickMode: 'adena' | 'paste' = 'adena';
  let loadVersion = 0;
  let visible: Envelope[] | null = null;
  const listEl = h('div', { class: 'env-list', 'aria-live': 'polite' });
  const localEl = h('div', { class: 'local-list' });
  const status = statusBox();
  // Focus target after a cancel removes the row (and its buttons) from the list.
  // (The wrapper is display: contents and cannot take focus: use its polite region, which shows the success.)
  const statusFocus = status.el.querySelector<HTMLElement>('[role=status]')!;
  statusFocus.tabIndex = -1;
  const settled = new Map<number, Fate>();
  const signing = new Set<number>();
  const pending = new Map<number, { hash: string; deliverTx?: unknown }>();
  const checking = new Set<number>();
  const pendingKey = (id: number) => JSON.stringify(['flick.cancel', cfg().chainId, cfg().realmPath, id]);
  const submitted = (id: number) => {
    if (!pending.has(id)) {
      try {
        const hash = sessionStorage.getItem(pendingKey(id));
        if (hash !== null) pending.set(id, { hash });
      } catch { /* Use the in-memory guard. */ }
    }
    return pending.get(id);
  };
  const clearPending = (id: number) => {
    pending.delete(id);
    try { sessionStorage.removeItem(pendingKey(id)); } catch { /* Storage disabled. */ }
  };
  const listedKeys = new Set<string>();
  /** Saved links shown (in pages of LOCAL_PAGE); "Show N more" adds the next page. */
  let localShown = LOCAL_PAGE;

  // Only read rows near the viewport. Rebuilding a list during paging or
  // wallet discovery should not send dozens of repeated RPC calls.
  const rowChecks = new WeakMap<Element, () => void>();
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !target.isConnected) continue;
      observer?.unobserve(target);
      rowChecks.get(target)?.();
    }
  }, { rootMargin: '300px' });
  const reads = new Map<number, { until: number; result: Promise<Envelope | null> }>();
  const readEnvelope = (id: number) => {
    const cached = reads.get(id);
    if (cached && cached.until > Date.now()) return cached.result;
    const result = envelopeOf(cfg(), id);
    reads.set(id, { until: Date.now() + 15_000, result });
    void result.catch(() => {
      if (reads.get(id)?.result === result) reads.delete(id);
    });
    return result;
  };
  // Rows can be replaced many times without leaving My Flicks.
  let rowTimers: AbortController | undefined;
  ctx.signal.addEventListener('abort', () => {
    observer?.disconnect();
    rowTimers?.abort();
  });

  const loadChain = async (address: string | null) => {
    if (ctx.signal.aborted) return;
    rowTimers?.abort();
    const version = ++loadVersion;
    viewing = address;
    visible = null;
    listedKeys.clear();
    if (!address) {
      mount(listEl, h('p', { class: 'empty' }, t('mine.pickFirst')));
      void renderLocal();
      return;
    }
    mount(listEl, h('div', { class: 'loading', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), t('mine.loading')));
    try {
      const list = await envelopesBy(cfg(), address);
      if (ctx.signal.aborted || version !== loadVersion) return;
      resolvePending(address, list);
      renderChain(list);
      renderLocal();
    } catch (e) {
      if (ctx.signal.aborted || version !== loadVersion) return;
      mount(listEl, h('p', { role: 'alert' }, errorText(e)));
      renderLocal();
    }
  };

  const renderChain = (list: Envelope[]) => {
    if (ctx.signal.aborted) return;
    rowTimers?.abort();
    list = list.filter(env => !settled.has(env.id));
    visible = list;
    listedKeys.clear();
    if (list.length === 0) {
      mount(listEl, h('p', { class: 'empty' }, t('mine.none')), navLink('/send', t('home.ctaSend'), 'btn btn-primary'));
      return;
    }
    rowTimers = new AbortController();
    const { signal } = rowTimers;
    const records = recordsFor(cfg().chainId, cfg().realmPath);
    mount(listEl, h('ul', { class: 'envs' }, ...list.map((env) => {
      const rec = env.kind === 'link'
        ? records.find((r) => r.id === env.id && r.pubKeyHex === env.key && r.sender === env.sender)
        : null;
      if (rec) listedKeys.add(rec.pubKeyHex);
      return envItem(env, rec ?? null, signal);
    })));
  };

  const verify = async (env: Envelope) => {
    const tx = submitted(env.id);
    if (!tx || checking.has(env.id)) return;
    checking.add(env.id);
    status.set('busy', t('mine.checking'));
    const refresh = async () => {
      reads.delete(env.id);
      if (viewing === env.sender) await loadChain(viewing);
    };
    const outcome = await checkCancellation(cfg(), tx, env.id, env.sender, ctx.signal, refresh);
    checking.delete(env.id);
    if (ctx.signal.aborted) return;
    const fate = outcome === 'confirmed' ? 'cancelled' :
      settled.get(env.id) ?? await settlement(cfg(), env.id, ctx.signal).catch(() => null);
    if (ctx.signal.aborted) return;
    if (outcome !== 'unknown' || fate) clearPending(env.id);
    if (fate) settled.set(env.id, fate);
    await refresh();
    if (ctx.signal.aborted || viewing !== env.sender) return;
    if (outcome === 'confirmed') {
      status.set('success', t('mine.cancelled', { amount: fmt(env.amount), fee: fmt(env.fee) }));
    } else if (fate) {
      status.set('info', t('mine.outcome', { id: String(env.id), fate: t(`mine.st.${fate}`) }));
    } else if (outcome === 'failed') {
      status.set('error', t('mine.failed'));
    } else {
      const retry = button(t('mine.check'), () => void verify(env), 'btn btn-secondary btn-small');
      status.set('warn', t(tx.hash ? 'common.unconfirmed' : 'common.replyLost'),
        h('div', null, tx.hash ? txLine(tx.hash) : null, retry));
    }
    if (focusLost()) statusFocus.focus();
  };

  const envItem = (env: Envelope, rec: LinkRecord | null, signal: AbortSignal): HTMLElement => {
    const expired = env.expired || env.expires <= nowSeconds();
    const own = pickMode === 'adena' && walletState.account?.address === env.sender;
    const itemStatus = statusBox();
    const actions = h('div', { class: 'env-actions' });
    // After expiry a link still works until the refund is actually recorded.
    if (rec) actions.append(...linkActions(rec));
    let preview: HTMLElement | null = null;
    if (own && (signing.has(env.id) || submitted(env.id))) {
      if (!signing.has(env.id) && !checking.has(env.id)) {
        actions.append(button(t('mine.check'), () => void verify(env), 'btn btn-secondary btn-small'));
      }
    } else if (own) {
      const gross = env.amount + env.fee;
      const costs = costPreview(signal, () => confirm.hidden ? null : { func: 'Cancel', args: [String(env.id)], send: 0n },
        () => [bdRow(t('confirm.bd.amount'), gnot(env.amount)), bdRow(t('send.bd.fee'), gnot(env.fee)),
          bdRow(t('mine.refund'), gnot(gross), 'bd-total', t('mine.refundNote'))]);
      preview = costs.el;
      costs.el.hidden = true;
      // Two steps: "Cancel", then a confirm button that says what happens, plus a way back.
      const cancel = button(t('mine.cancel'), () => {
        cancel.hidden = true;
        confirm.hidden = false;
        keep.hidden = false;
        costs.el.hidden = false;
        costs.update(0);
        confirm.focus();
      }, 'btn btn-secondary btn-small');
      const keep = button(t('mine.keep'), () => {
        confirm.hidden = true;
        keep.hidden = true;
        costs.el.hidden = true;
        costs.update();
        cancel.hidden = false;
        itemStatus.clear();
        cancel.focus();
      }, 'btn btn-secondary btn-small', { hidden: true });
      const confirm = button(t('mine.cancelConfirm', { amount: fmt(gross) }), () => {
        void busy(confirm, async () => {
          if (signing.has(env.id) || submitted(env.id)) return;
          signing.add(env.id);
          keep.disabled = true;
          itemStatus.set('busy', t('send.st.approve'));
          try {
            const a = await requireAccount();
            if (a.address !== env.sender) {
              itemStatus.set('error', t('mine.notSender'));
              return;
            }
            if (!await costs.review(a.address)) {
              itemStatus.set('warn', t('cost.review'));
              return;
            }
            const tx = await wallet().call(a.address, 'Cancel', [String(env.id)], 0n, ctx.signal,
              () => costs.current() && confirm.isConnected && !confirm.hidden && viewing === env.sender && pickMode === 'adena');
            pending.set(env.id, tx);
            try { sessionStorage.setItem(pendingKey(env.id), tx.hash); } catch { /* In memory only. */ }
            confirm.hidden = keep.hidden = costs.el.hidden = true;
            itemStatus.clear();
            signing.delete(env.id);
            await verify(env);
          } catch (e) {
            itemStatus.set('error', errorText(e), errorExtra(e));
          } finally {
            signing.delete(env.id);
            keep.disabled = false;
            if (signal.aborted && !ctx.signal.aborted && !submitted(env.id) && visible) renderChain(visible);
          }
        });
      }, 'btn btn-danger btn-small', { hidden: true });
      actions.append(cancel, confirm, keep);
    }
    const mainId = fieldId('env');
    describeActions(actions, mainId);
    return h(
      'li',
      { class: `env ${expired ? 'is-expired' : ''}` },
      h('div', { class: 'env-main', id: mainId },
        gnot(env.amount, 'amount amount-lg'),
        h('span', { class: `pill ${env.kind === 'link' ? 'pill-link' : 'pill-handle'}` }, env.kind === 'link' ? t('mine.kindLink') : recipientLabel(env.key))),
      env.memo ? h('p', { class: 'env-memo' }, env.memo) : null,
      h('p', { class: 'env-meta' },
        `#${env.id} · ${t('mine.created', { date: formatDate(env.created) })} · `,
        countdown(env.expires, signal, true, true),
        ' · ',
        extLink(gnowebRealmUrl(cfg(), `e/${env.id}`), t('mine.onChain'), 'inline-link')),
      // "Cancel it yourself" only makes sense for the sender's own connected wallet (not read-only paste).
      expired ? h('p', { class: 'help' }, own ? t('mine.expiredHelp') : t('mine.expiredHelpReadOnly')) : null,
      preview,
      actions,
      itemStatus.el,
    );
  };

  const linkActions = (rec: LinkRecord, origin = location.origin): HTMLElement[] => {
    if (rec.id === null) return [];
    const url = claimUrl(origin, { id: rec.id, seedHex: rec.seedHex }, rec.chainId);
    const qrBox = h('div', { class: 'qr-inline', hidden: true });
    const qrBtn = button(t('mine.showQr'), () => {
      if (qrBox.hidden && !qrBox.firstChild) qrBox.append(qrCode(url, t('send.res.qrLabel')));
      qrBox.hidden = !qrBox.hidden;
      qrBtn.setAttribute('aria-expanded', String(!qrBox.hidden));
    }, 'btn btn-secondary btn-small', { 'aria-expanded': 'false' });
    return [copyButton(url, t('mine.copyLink'), 'btn btn-secondary btn-small'), qrBtn, qrBox];
  };

  // Old testnet records still live on this origin. Expose only local copy
  // and QR actions, never look up these IDs or cancel them on mainnet.
  const oldOnyxLinks = () => {
    if (!wasOnyxSite(location.origin, cfg().chainId)) return null;
    const records = recordsFor('onyx-1', cfg().realmPath).filter(rec => rec.id !== null);
    const openOnyx = extLink(onyxOrigin + '/mine', t('mine.openOnyx'));
    if (!records.length) return h('p', { class: 'help' }, openOnyx);
    return h('details', { class: 'section' },
      h('summary', null, t('mine.onyxTitle')),
      h('p', { class: 'help' }, t('mine.onyxHelp'), ' ', openOnyx),
      h('ul', { class: 'envs' }, ...records.map(rec =>
        h('li', { class: 'env' },
          h('div', { class: 'env-main' }, gnot(BigInt(rec.amount), 'amount'), '#' + rec.id),
          h('div', { class: 'env-actions' }, ...linkActions(rec, onyxOrigin))))));
  };

  const renderLocal = () => {
    observer?.disconnect();
    const all = recordsFor(cfg().chainId, cfg().realmPath);
    if (all.length === 0) {
      mount(localEl, h('p', { class: 'empty' }, t('mine.localNone')));
      return;
    }
    // Flicks already listed under "Waiting on chain" (with their links) are not repeated here.
    const records = all.filter((rec) => !listedKeys.has(rec.pubKeyHex));
    if (records.length === 0) {
      mount(localEl, h('p', { class: 'empty' }, t('mine.localAllAbove')), h('p', null, forgetAllButton()));
      return;
    }
    const list = h('ul', { class: 'envs' });
    /** A row was auto-forgotten: when none are left, show the empty state. */
    const removed = () => {
      if (list.isConnected && !list.firstElementChild) void renderLocal();
    };
    // One damaged record must not blank the whole list: a row that can't be built is skipped.
    const rows = records.slice(0, localShown).map((rec): HTMLElement | null => {
      try {
        return localRow(rec, removed);
      } catch {
        return null;
      }
    }).filter((r): r is HTMLElement => r !== null);
    list.append(...rows);
    const rest = records.length - localShown;
    const more = rest > 0
      ? button(t('mine.showMore', { n: Math.min(rest, LOCAL_PAGE) }), () => {
          const firstNew = localShown;
          localShown += LOCAL_PAGE;
          void renderLocal();
          // Continue at the first newly shown row (the button itself is gone).
          localEl.querySelectorAll<HTMLElement>('li.env')[firstNew]?.querySelector<HTMLElement>('button')?.focus();
        }, 'btn btn-secondary btn-small')
      : null;
    mount(localEl, list, more ? h('p', null, more) : null, h('p', null, forgetAllButton()));
  };

  const localRow = (rec: LinkRecord, removed: () => void): HTMLElement => {
    // Parts that can fail on a damaged record come first, before anything is fetched.
    const amount = gnot(toUgnot(rec.amount), 'amount');
    const created = t('mine.created', { date: formatDate(Math.floor(rec.created / 1000)) });
    const st = h('span', { class: 'pill pill-muted' }, rec.id === null ? t('mine.st.unconfirmed') : '…');
    const actions = h('div', { class: 'env-actions' });
    const forget = button(t('mine.forget'), () => {
      if (!forgetRecord(rec.pubKeyHex)) return status.set('error', t('mine.forgetFailed'));
      void renderLocal();
    }, 'btn-link');
    actions.append(forget);
    const mainId = fieldId('local');
    describeActions(actions, mainId);
    const row = h('li', { class: 'env' },
      h('div', { class: 'env-main', id: mainId }, amount, st),
      rec.memo ? h('p', { class: 'env-memo' }, rec.memo) : null,
      h('p', { class: 'env-meta' }, rec.id !== null ? `#${rec.id} · ` : '', created),
      actions);
    const id = rec.id;
    if (id !== null) {
      const check = () => void (settled.has(id) ? Promise.resolve(null) : readEnvelope(id)).then(async (e) => {
        // Gone on chain and past its expiry: nothing left to do with it, forget it quietly.
        if (!row.isConnected || ctx.signal.aborted) return;
        if (e === null) {
          const fate = settled.get(id) ?? await settlement(cfg(), id, ctx.signal).catch(() => null);
          if (!row.isConnected || ctx.signal.aborted) return;
          if (fate) {
            settled.set(id, fate);
            clearPending(id);
            st.textContent = t(`mine.st.${fate}`);
          } else {
            st.textContent = t('mine.st.closed');
            const retry = button(t('mine.check'), () => {
              retry.remove();
              reads.delete(id);
              check();
            }, 'btn-link');
            actions.prepend(retry);
          }
          // Remove expired secrets from storage but leave the receipt visible this visit.
          if (autoForgettable(rec, true, Date.now()) && forgetRecord(rec.pubKeyHex)) {
            forget.replaceWith(button(t('mine.forget'), () => { row.remove(); removed(); }, 'btn-link'));
          }
          return;
        }
        if (e.kind !== 'link' || e.id !== id || e.key !== rec.pubKeyHex || e.sender !== rec.sender) throw Error();
        const expired = e.expired || e.expires <= nowSeconds();
        st.textContent = expired ? t('mine.st.expired') : t('mine.st.open');
        st.className = 'pill pill-link';
        const controls = linkActions(rec);
        for (const control of controls) if (control.matches('button')) addDescribedBy(control, mainId);
        actions.prepend(...controls);
      }).catch(() => {
        if (!row.isConnected || ctx.signal.aborted) return;
        st.textContent = t('mine.st.unconfirmed');
        const retry = button(t('common.retry'), () => {
          retry.remove();
          st.textContent = '…';
          reads.delete(id);
          check();
        }, 'btn-link');
        addDescribedBy(retry, mainId);
        actions.prepend(retry);
      });
      if (observer) {
        rowChecks.set(row, check);
        observer.observe(row);
      } else check();
    }
    return row;
  };

  const forgetAllButton = () => button(t('mine.forgetAll'), () => {
    if (window.confirm(t('mine.forgetAllConfirm'))) {
      if (!forgetAll(cfg().chainId, cfg().realmPath)) return status.set('error', t('mine.forgetFailed'));
      if (visible) renderChain(visible);
      void renderLocal();
    }
  }, 'btn-link');

  const readOnlyNote = h('p', { class: 'help', hidden: true }, t('mine.pasteReadOnly'));
  const picker = addressPicker({
    signal: ctx.signal,
    confirmPaste: false,
    purpose: 'view',
    onModeChange: (m) => {
      pickMode = m;
      if (visible) renderChain(visible);
      readOnlyNote.hidden = m !== 'paste';
    },
    onChange: (a) => {
      if (a !== viewing) void loadChain(a);
    },
  });
  onWalletChange(() => {
    if (viewing) void loadChain(viewing);
  }, ctx.signal);

  void renderLocal();
  if (!viewing) mount(listEl, h('p', { class: 'empty' }, t('mine.pickFirst')));

  return h(
    'div',
    { class: 'page page-mine' },
    pageHead(t('mine.title'), t('mine.lead')),
    card(h('h2', { class: 'card-title' }, t('mine.whoTitle')), picker, readOnlyNote),
    h('section', { class: 'section', 'aria-labelledby': 'mine-chain' }, h('h2', { id: 'mine-chain' }, t('mine.chainTitle')), status.el, listEl),
    h('section', { class: 'section', 'aria-labelledby': 'mine-local' },
      h('h2', { id: 'mine-local' }, t('mine.localTitle')),
      h('p', { class: 'help' }, t('mine.localHelp')),
      localEl),
    oldOnyxLinks(),
  );
}

/** "To a Discord user" instead of the raw handle (numeric ids mean nothing to people). */
export function recipientLabel(handle: string): string {
  const platform = { discord: 'Discord', telegram: 'Telegram', x: 'X' }[handle.split(':')[0] ?? ''];
  return platform ? t('mine.toPlatform', { platform }) : t('mine.toChatUser');
}

/** Records whose tx result was never read: find their id by matching the link key. */
function resolvePending(sender: string, list: Envelope[]): void {
  for (const rec of recordsFor(cfg().chainId, cfg().realmPath)) {
    if (rec.id !== null || rec.sender !== sender) continue;
    const env = list.find((e) => e.kind === 'link' && e.key === rec.pubKeyHex);
    if (env) upsertRecord({ ...rec, id: env.id });
  }
}

/**
 * Every row has the same "Cancel", "Copy link", "QR" and "Forget" buttons: describe
 * each by its row's amount and status, so they make sense out of context (WCAG 2.4.6).
 */
function describeActions(actions: HTMLElement, id: string): void {
  for (const b of actions.querySelectorAll('button')) addDescribedBy(b, id);
}
