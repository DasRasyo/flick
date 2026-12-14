import { costPreview } from '../ui/costs';
import { cfg, wallet } from '../env';
import { t, tn } from '../i18n';
import { normalizeAddress } from '../lib/bech32';
import { getRealmConfig, payStatus, type PayStatus, type RealmConfig } from '../lib/realm';
import { confirmedEvent, matchesEvent } from '../lib/txresult';
import { WalletError } from '../lib/wallet';
import { MAX_UGNOT, parseGnot } from '../lib/ugnot';
import { isMobile, isRef, memoOk, sleepUnlessAborted } from '../lib/util';
import type { PageCtx } from '../router';
import {
  amountEntry,
  bdRow,
  fmtPlain,
  errorExtra,
  focusTitle,
  addr,
  amountPlaceholder,
  busy,
  button,
  card,
  celebrate,
  errorText,
  fieldId,
  fmt,
  gnot,
  navLink,
  notice,
  pageHead,
  requireAccount,
  shareOrCopyButton,
  statusBox,
  txLine,
  walletPanel,
} from '../ui/components';
import { h, mount } from '../ui/dom';

interface PayReq {
  to: string;
  amount: bigint | null;
  ref: string;
  note: string;
}

export function parsePayParams(q: URLSearchParams): PayReq | null {
  const to = normalizeAddress(q.get('to') ?? '');
  const ref = q.get('ref') ?? '';
  if (!to || !isRef(ref)) return null;
  let amount: bigint | null = null;
  const a = q.get('amount');
  if (a !== null && a !== '') {
    const m = /^(\d+)ugnot$/.exec(a);
    if (m && m[1]) amount = BigInt(m[1]);
    else {
      const r = parseGnot(a);
      if (!r.ok) return null;
      amount = r.ugnot;
    }
    if (amount <= 0n || amount > MAX_UGNOT) return null;
  }
  let note = (q.get('note') ?? '').trim();
  if (!memoOk(note, 140)) note = '';
  return { to, amount, ref, note };
}

/**
 * A request counts as paid only when the recorded total reaches the requested
 * amount: anyone can add small payments under the same reference.
 */
export function isFullyPaid(requested: bigint | null, total: bigint): boolean {
  return requested === null ? total > 0n : total >= requested;
}

/** What is still owed on a fixed-amount request, or null if nothing / any amount. */
export function remainingAmount(requested: bigint | null, total: bigint): bigint | null {
  if (requested === null || total <= 0n || total >= requested) return null;
  return requested - total;
}

/**
 * What the fixed-amount button should pay to finish a partly paid request.
 * The realm refuses payments below `min`, so a remainder smaller than that is
 * rounded up to `min` (`topUp: true`, explained to the payer).
 */
export function amountToFinish(requested: bigint | null, total: bigint, min: bigint): { amount: bigint; topUp: boolean } | null {
  const rest = remainingAmount(requested, total);
  if (rest === null) return null;
  return rest < min ? { amount: min, topUp: true } : { amount: rest, topUp: false };
}

/** A shared request total can move because somebody else paid. */
export function matchesPayment(before: PayStatus | null, after: PayStatus | null, payer: string, amount: bigint): boolean {
  return !!after && after.lastPayer === payer &&
    after.count === (before?.count ?? 0) + 1 &&
    after.total === (before?.total ?? 0n) + amount;
}

function paidNote(req: PayReq, s: PayStatus): HTMLElement {
  const full = isFullyPaid(req.amount, s.total);
  const total = fmt(s.total);
  const payments = tn('count.payments', s.count);
  const msg = full
    ? t('pay.paidFull', { total, payments })
    : t('pay.paidPartial', { total, want: fmt(req.amount ?? 0n), payments });
  return h('div', { class: `status ${full ? 'status-success' : 'status-warn'}` }, h('div', { class: 'status-body' }, h('p', null, msg)));
}

export default function pay(ctx: PageCtx) {
  ctx.setTitle(t('pay.title'));
  const req = parsePayParams(ctx.url.searchParams);
  if (!req) {
    return h('div', { class: 'page' }, pageHead(t('pay.bad.title'), t('pay.bad.text')), card(navLink('/', t('common.home'), 'btn btn-secondary')));
  }
  const root = h('div', { class: 'page page-pay' });
  const status = statusBox();
  const prior = h('div', { 'aria-live': 'polite' });
  let before: PayStatus | null = null;
  /** Amount the fixed-amount button pays: the full request, or what is still missing. */
  let fixedAmount: bigint | null = req.amount;
  const head = h('div');
  const setHead = (paid: boolean) => mount(head, pageHead(paid ? t('pay.paidHeading') : t('pay.title'), paid ? t('pay.paidLead') : t('pay.lead')));
  let rc: RealmConfig | null = null;
  const topUpNote = h('div');
  setHead(false);

  const amountInput = h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: amountPlaceholder(), class: 'input input-amount' });
  const amountField = req.amount === null
    ? amountEntry({
        label: t('pay.amount'),
        input: h('div', { class: 'amount-wrap' }, amountInput, h('span', { class: 'amount-unit', 'aria-hidden': 'true' }, 'GNOT')),
        control: amountInput,
        id: fieldId('pamount'),
      })
    : null;

  const payBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block' },
    req.amount !== null ? t('pay.cta', { amount: fmt(req.amount) }) : t('pay.ctaAny'));

  const paymentAmount = () => {
    const parsed = parseGnot(amountInput.value);
    return fixedAmount ?? (parsed.ok ? parsed.ugnot : null);
  };
  const costs = costPreview(ctx.signal, () => {
    const send = paymentAmount();
    if (!rc || rc.paused || send === null || send < rc.minAmount) return null;
    return req.amount === null ? { func: 'Pay', args: [req.to, req.ref], send }
      : { func: 'PayIfUnchanged', args: [req.to, req.ref, String(before?.total ?? 0n)], send };
  }, () => {
    const amount = paymentAmount();
    return amount ? [bdRow(t('send.bd.recipient'), gnot(amount))] : [];
  });
  amountInput.addEventListener('input', () => costs.update());

  /** Adapts heading and button to what was already paid under this request. */
  const applyPrior = (s: PayStatus | null) => {
    const total = s?.total ?? 0n;
    const full = req.amount !== null && total > 0n && isFullyPaid(req.amount, total);
    const finish = amountToFinish(req.amount, total, rc?.minAmount ?? 0n);
    setHead(full);
    // Toggle only the style classes: the button may be busy (keep its spinner class).
    payBtn.classList.toggle('btn-secondary', full);
    payBtn.classList.toggle('btn-primary', !full);
    mount(topUpNote, finish?.topUp && rc ? h('p', { class: 'help' }, t('pay.minTopUp', { min: fmtPlain(rc.minAmount) })) : null);
    if (req.amount === null) return;
    fixedAmount = finish?.amount ?? req.amount;
    payBtn.textContent = full
      ? t('pay.payAgain')
      : finish?.topUp
        ? t('pay.cta', { amount: fmt(finish.amount) })
        : finish
          ? t('pay.ctaRemaining', { amount: fmt(finish.amount) })
          : t('pay.cta', { amount: fmt(req.amount) });
  };

  // A slow initial response must never overwrite the pre-signing check.
  let refreshId = 0;
  const refreshPrior = async () => {
    const id = ++refreshId;
    try {
      const [settings, latest] = await Promise.all([
        getRealmConfig(cfg()).catch(() => null),
        payStatus(cfg(), req.to, req.ref),
      ]);
      if (ctx.signal.aborted || id !== refreshId) return false;
      rc = settings;
      before = latest;
      mount(prior, before && before.total > 0n ? paidNote(req, before) : null);
      applyPrior(before);
      costs.update(0);
      return true;
    } catch {
      return false;
    }
  };
  void refreshPrior();

  payBtn.addEventListener('click', () => void busy(payBtn, async () => {
    status.clear();
    const shownTotal = before?.total ?? 0n;
    const shownAmount = amountInput.value;
    let amount = fixedAmount;
    if (amount === null) {
      const r = parseGnot(amountInput.value);
      if (!r.ok) {
        amountField?.setError(t(`amount.err.${r.error}`));
        amountInput.focus();
        return;
      }
      amountField?.setError(null);
      amount = r.ugnot;
    }
    let account;
    try {
      status.set('busy', t('send.st.connecting'));
      account = await requireAccount();
    } catch (e) {
      status.set('error', errorText(e), errorExtra(e));
      return;
    }
    if (account.address === req.to) {
      status.set('error', t('pay.err.self'));
      return;
    }
    const checked = await refreshPrior();
    if (ctx.signal.aborted) return;
    if (!checked || !rc) {
      status.set('error', t('pay.err.check'));
      return;
    }
    const reviewed = before;
    const baseTotal = reviewed?.total ?? 0n;
    if (baseTotal !== shownTotal || (req.amount === null ? amountInput.value !== shownAmount : amount !== fixedAmount)) {
      status.set('warn', t('pay.err.changed'));
      return;
    }
    if (rc.paused) {
      status.set('error', t('send.paused'));
      return;
    }
    if (baseTotal + amount > MAX_UGNOT) {
      status.set('error', t('amount.err.tooLarge'));
      return;
    }
    if (amount < rc.minAmount) {
      status.set('error', t('pay.err.min', { min: fmtPlain(rc.minAmount) }));
      return;
    }
    if (!await costs.review(account.address)) {
      status.set('warn', t('cost.review'));
      return;
    }
    status.set('busy', t('send.st.approve'));
    let tx;
    try {
      // Another wallet may settle while Adena is open. Check the reviewed
      // total inside the same transaction that forwards a fixed payment.
      tx = req.amount === null
        ? await wallet().call(account.address, 'Pay', [req.to, req.ref], amount, ctx.signal, () => costs.current() && amountInput.value === shownAmount)
        : await wallet().call(account.address, 'PayIfUnchanged', [req.to, req.ref, baseTotal.toString()], amount, ctx.signal, costs.current);
    } catch (e) {
      if (e instanceof WalletError && e.kind === 'txFailed' && e.detail.includes('payment total changed')) {
        const updated = await refreshPrior();
        status.set('warn', updated ? t('pay.err.changed') : t('pay.err.check'));
        return;
      }
      status.set('error', errorText(e), errorExtra(e));
      return;
    }
    status.set('busy', t('pay.st.confirming'));
    const paidAmount = amount;
    const fields = { payer: account.address, to: req.to, ref: req.ref, amount: amount.toString() };
    const receipt = matchesEvent(tx.deliverTx, cfg().realmPath, 'Paid', fields);
    const checkResult = async (attempts: number) => {
      let after: PayStatus | null = null;
      const deadline = Date.now() + 30_000;
      for (let i = 0; i < attempts && !ctx.signal.aborted && Date.now() < deadline; i++) {
        try {
          after = await payStatus(cfg(), req.to, req.ref);
        } catch {
          /* retry while the read endpoint catches up */
        }
        if (receipt || (after && after.total > baseTotal) || i + 1 === attempts || ctx.signal.aborted) break;
        const wait = Math.min(2000, deadline - Date.now());
        if (wait <= 0) break;
        await sleepUnlessAborted(wait, ctx.signal);
      }
      if (ctx.signal.aborted) return;
      // An intervening contribution can hide this payment in PayStatus.
      // Recheck the actual receipt as well on every read-only retry.
      const verified = receipt || matchesPayment(reviewed, after, account.address, paidAmount) ||
        await confirmedEvent(cfg(), tx, 'Paid', fields);
      if (ctx.signal.aborted) return;
      const retry = button(t('pay.checkAgain'), () => void busy(retry, () => checkResult(1)), 'btn btn-secondary');
      mount(
        root,
        h('div', { class: 'result' },
          verified ? celebrate() : null,
          verified
            ? pageHead(t('pay.done.title'), t('pay.done.lead', { amount: fmt(paidAmount) }), t('pay.done.eyebrow'))
            : pageHead(t('pay.pending.title'), t(tx.hash ? 'pay.pending.lead' : 'common.replyLost')),
          card(
            h('p', null, t('pay.to'), ' ', addr(req.to, true)),
            verified && after && after.total >= baseTotal + paidAmount ? paidNote(req, after) : null,
            tx.hash ? txLine(tx.hash) : null,
          ),
          h('div', { class: 'btn-row' }, verified ? navLink('/send', t('claim.ctaOwn'), 'btn btn-secondary') : retry)),
      );
      focusTitle();
    };
    await checkResult(tx.hash ? 15 : 1);
  }));

  mount(
    root,
    head,
    h('section', { class: 'envelope', 'aria-label': t('pay.requestLabel') },
      h('div', { class: 'envelope-amount' }, req.amount !== null ? gnot(req.amount, 'amount amount-xl') : h('p', { class: 'any-amount' }, t('pay.youChoose'))),
      req.note ? h('blockquote', { class: 'envelope-memo' }, h('p', null, req.note), h('footer', null, t('pay.noteUnverified'))) : null,
      h('dl', { class: 'envelope-meta' },
        h('div', { class: 'meta-wide' },
          h('dt', null, t('pay.to')),
          h('dd', null, addr(req.to, true, 'addr addr-block'), h('span', { class: 'meta-sub meta-ref' }, `${t('pay.ref')}: `, h('code', null, req.ref)))))),
    prior,
    // Phones can't pay (Adena is a desktop extension): offer to move the request to a computer.
    isMobile()
      ? card(notice('info', h('p', null, t('pay.mobile')), shareOrCopyButton({ title: 'Flick', url: () => location.href }, t('common.sendPage'), 'btn btn-secondary')),
          h('p', { class: 'help' }, t('pay.trust')))
      : card(amountField?.el ?? null, walletPanel(ctx.signal), topUpNote, costs.el, payBtn, status.el, h('p', { class: 'help' }, t('pay.trust'))),
  );
  return root;
}
