import { actionPath } from '../lib/action-links';
import { cfg } from '../env';
import { t, tn } from '../i18n';
import { getRealmConfig, payStatus, type RealmConfig } from '../lib/realm';
import { formatGnotInput, parseGnot } from '../lib/ugnot';
import { byteLength, randomRef } from '../lib/util';
import type { PageCtx } from '../router';
import {
  amountEntry,
  fmtPlain,
  addDescribedBy,
  type AddressPickerApi,
  focusTitle,
  addr,
  addressPicker,
  emptyPickerDraft,
  type PickerDraft,
  busy,
  button,
  card,
  celebrate,
  copyButton,
  errorText,
  field,
  fieldId,
  fmt,
  gnot,
  memoError,
  pageHead,
  qrCode,
  shareButton,
  statusBox,
} from '../ui/components';
import { h, mount } from '../ui/dom';

const NOTE_MAX = 140;

interface Req {
  to: string;
  amount: bigint | null;
  note: string;
  ref: string;
  link: string;
}

const state: { result: Req | null; picker: PickerDraft; amount: string; note: string } = { result: null, picker: emptyPickerDraft(), amount: '', note: '' };

/**
 * Builds the /pay link. `amount` is a GNOT decimal string with "." (see NOTES.md),
 * written so that it can never look like a thousands group ("1.1250", not "1.125").
 */
export function payLink(origin: string, r: { to: string; amount: bigint | null; ref: string; note: string }, chainId: string): string {
  const q = new URLSearchParams();
  q.set('to', r.to);
  if (r.amount !== null) q.set('amount', formatGnotInput(r.amount));
  q.set('ref', r.ref);
  if (r.note) q.set('note', r.note);
  return `${origin}${actionPath(chainId, '/pay')}?${q.toString()}`;
}

export default function request(ctx: PageCtx) {
  state.result = null;
  state.picker = emptyPickerDraft();
  state.amount = '';
  state.note = '';
  ctx.setTitle(t('request.title'));
  const root = h('div', { class: 'page page-request' });
  const draw = () => mount(root, state.result ? resultView(ctx, state.result, draw) : formView(ctx, draw));
  draw();
  return root;
}

/** Share text for a request: amount and note when known. */
export function requestShareText(r: { amount: bigint | null; note: string }): string {
  if (r.amount !== null && r.note) return t('request.shareText', { amount: fmt(r.amount), note: r.note });
  if (r.amount !== null) return t('request.shareTextAmount', { amount: fmt(r.amount) });
  if (r.note) return t('request.shareTextNote', { note: r.note });
  return t('request.shareTextAny');
}

function formView(ctx: PageCtx, redraw: () => void): HTMLElement {
  let to: string | null = null;
  const status = statusBox();
  let needsTick = false;
  let pickerApi: AddressPickerApi | null = null;
  // A typo here sends other people's GNOT to the wrong address: make pasted addresses be double-checked, as on claims.
  const picker = addressPicker({
    signal: ctx.signal,
    confirmPaste: true,
    purpose: 'request',
    draft: state.picker,
    onReady: (api) => {
      pickerApi = api;
    },
    onChange: (a, tick) => {
      to = a;
      needsTick = !!tick;
    },
  });

  const amountInput = h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: t('request.anyAmount'), class: 'input input-amount', value: state.amount });
  amountInput.addEventListener('input', () => {
    state.amount = amountInput.value;
  });
  const amountField = amountEntry({
    label: t('request.amount'),
    input: h('div', { class: 'amount-wrap' }, amountInput, h('span', { class: 'amount-unit', 'aria-hidden': 'true' }, 'GNOT')),
    control: amountInput,
    id: fieldId('ramount'),
    hint: t('request.amountHint'),
  });
  const noteInput = h('input', { type: 'text', class: 'input', placeholder: t('request.notePlaceholder'), autocomplete: 'off', value: state.note });
  const counter = h('span', { class: 'counter', id: fieldId('rnote-count') });
  const noteField = field({ label: t('request.note'), input: noteInput, id: fieldId('rnote'), extra: counter });
  addDescribedBy(noteInput, counter.id);
  const noteChanged = () => {
    state.note = noteInput.value;
    const n = byteLength(noteInput.value);
    counter.textContent = t('send.noteCounter', { n, max: NOTE_MAX });
    counter.classList.toggle('is-over', n > NOTE_MAX);
    noteField.setError(memoError(noteInput.value, NOTE_MAX));
  };
  noteInput.addEventListener('input', noteChanged);
  counter.textContent = t('send.noteCounter', { n: byteLength(noteInput.value), max: NOTE_MAX });
  if (noteInput.value) noteChanged();

  const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-lg btn-block' }, t('request.create'));
  const form = h('form', { class: 'form', novalidate: true },
    h('h2', { class: 'card-title' }, t('request.whereTitle')), picker,
    amountField.el, noteField.el, submit, status.el);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void busy(submit, submitForm);
  });
  const submitForm = async () => {
    status.clear();
    if (!to) {
      const msg = needsTick ? t('picker.tickFirst') : t('request.err.address');
      // Shown at the address field itself when it is empty; otherwise here, with focus on what is missing.
      if (!pickerApi?.showMissing(msg)) status.set('error', msg);
      return;
    }
    const recipient = to;
    const enteredAmount = amountInput.value;
    let amount: bigint | null = null;
    if (amountInput.value.trim()) {
      const r = parseGnot(amountInput.value);
      if (!r.ok) {
        amountField.setError(t(`amount.err.${r.error}`));
        amountInput.focus();
        return;
      }
      amount = r.ugnot;
      let conf: RealmConfig;
      try {
        conf = await getRealmConfig(cfg());
      } catch (e) {
        status.set('error', errorText(e));
        return;
      }
      if (ctx.signal.aborted || to !== recipient || amountInput.value !== enteredAmount) return;
      if (amount < conf.minAmount) {
        amountField.setError(t('request.err.min', { min: fmtPlain(conf.minAmount) }));
        amountInput.focus();
        return;
      }
    }
    amountField.setError(null);
    const noteErr = memoError(noteInput.value, NOTE_MAX);
    if (noteErr) {
      noteField.setError(noteErr);
      noteInput.focus();
      return;
    }
    noteField.setError(null);
    const ref = randomRef(12);
    const note = noteInput.value.trim();
    state.result = { to, amount, note, ref, link: payLink(location.origin, { to, amount, ref, note }, cfg().chainId) };
    // "Make another request" starts with the same address, a fresh amount and note.
    state.amount = '';
    state.note = '';
    redraw();
    focusTitle();
  };

  return h('div', null, pageHead(t('request.title'), t('request.lead')), card(form), h('p', { class: 'fine-print' }, t('request.finePrint')));
}

/**
 * How far a request is paid: 'almost' when what is missing is below the
 * minimum payment (the payer then has to send the minimum to finish it).
 */
export function requestPayState(amount: bigint | null, total: bigint, min: bigint): 'none' | 'partial' | 'almost' | 'paid' {
  if (total <= 0n) return 'none';
  if (amount === null || total >= amount) return 'paid';
  return amount - total < min ? 'almost' : 'partial';
}

function resultView(ctx: PageCtx, r: Req, redraw: () => void): HTMLElement {
  const live = statusBox();
  let min: bigint | null = null;
  let minCheckedAt = 0;
  const loadMin = async (): Promise<bigint | null> => {
    if (min === null || Date.now() - minCheckedAt >= 60_000) {
      min = await getRealmConfig(cfg()).then((c) => c.minAmount, () => null);
      minCheckedAt = Date.now();
    }
    return min;
  };
  live.set('busy', t('request.waiting'));
  // "Keep this page open to see the payment arrive": hidden once it is paid.
  const recipient = h('span', null, t('request.res.recipient'));
  const keepOpen = h('p', { class: 'help' }, t('request.res.noTx'));
  const head = pageHead(t('request.res.title'), r.amount !== null ? [t('request.res.leadAmount'), ' ', gnot(r.amount)] : t('request.res.leadAny'));
  let stopped = false;
  ctx.signal.addEventListener('abort', () => (stopped = true));
  /** Last status shown: a poll with the same result must not re-announce it (the box is a live region). */
  let received = 0n;
  let lastMsg = '';
  const show = (kind: 'success' | 'info', msg: string) => {
    if (msg === lastMsg) return;
    lastMsg = msg;
    live.set(kind, msg);
  };
  const poll = async () => {
    while (!stopped) {
      try {
        const s = await payStatus(cfg(), r.to, r.ref);
        if (stopped) return;
        if (s && s.total > 0n) {
          const enough = r.amount === null || s.total >= r.amount;
          const min = enough ? 0n : (await loadMin()) ?? 0n;
          if (stopped) return;
          const state = requestPayState(r.amount, s.total, min);
          if (state === 'paid') {
            show('success', t('request.paid', { total: fmt(s.total), payments: tn('count.payments', s.count) }));
            if (received !== s.total) {
              received = s.total;
              recipient.textContent = t('request.res.to');
              const lead = head.querySelector<HTMLElement>('.lead');
              if (lead) mount(lead, t('request.res.received'), ' ', gnot(s.total));
            }
            if (!keepOpen.hidden) {
              if (r.amount !== null) recipient.parentElement?.before(live.el);
              keepOpen.hidden = true;
              head.before(celebrate());
              const h1 = head.querySelector('h1');
              if (h1) h1.textContent = t('request.res.paidTitle');
              ctx.setTitle(t('request.res.paidTitle'));
            }
          }
          else if (state === 'almost') {
            show('info', t('request.almostPaid', { total: fmt(s.total), want: fmt(r.amount ?? 0n), rest: fmt((r.amount ?? 0n) - s.total), min: fmt(min) }));
          } else show('info', t('request.partial', { total: fmt(s.total), want: fmt(r.amount ?? 0n) }));
          // Open requests keep receiving contributions under the same reference.
          if (enough && r.amount !== null) return;
        }
      } catch {
        /* transient: keep polling */
      }
      // Every 2 s for the first minute (a payer is usually quick), then 5 s; and
      // at once when this tab comes back into view (the payer often pays from
      // another tab or device and then switches back).
      const wait = Date.now() - pollStart < 60_000 ? 2_000 : 5_000;
      await new Promise<void>((res) => {
        const done = () => {
          clearTimeout(timer);
          document.removeEventListener('visibilitychange', onVisible);
          window.removeEventListener('focus', done);
          res();
        };
        const onVisible = () => { if (document.visibilityState === 'visible') done(); };
        const timer = setTimeout(done, wait);
        document.addEventListener('visibilitychange', onVisible);
        window.addEventListener('focus', done);
      });
    }
  };
  const pollStart = Date.now();
  void poll();

  const linkInput = h('input', { type: 'text', readonly: true, class: 'input mono link-input', value: r.link, 'aria-label': t('request.linkLabel') });
  linkInput.addEventListener('focus', () => linkInput.select());
  const share = shareButton({ title: 'Flick', text: requestShareText(r), url: r.link });
  return h(
    'div',
    { class: 'result' },
    head,
    card(
      h('p', null, recipient, ' ', addr(r.to, true)),
      r.note ? h('p', { class: 'memo-line' }, t('send.res.note'), ' ', h('q', { class: 'memo' }, r.note)) : null,
      h('div', { class: 'link-box' }, linkInput),
      h('div', { class: 'btn-row' }, copyButton(r.link, t('request.copy'), 'btn btn-primary btn-lg'), share),
      h('figure', { class: 'qr-wrap' }, qrCode(r.link, t('request.qrLabel')), h('figcaption', null, t('request.qrCaption'))),
      live.el,
      keepOpen,
    ),
    h('div', { class: 'btn-row' }, button(t('request.another'), () => {
      stopped = true;
      state.result = null;
      ctx.setTitle(t('request.title'));
      redraw();
      focusTitle();
    }, 'btn btn-secondary')),
  );
}
