import { cfg, wallet } from '../env';
import { t } from '../i18n';
import { costPreview } from '../ui/costs';
import { gasFeeFromPrice, currentGasPrice, fallbackGasFee, gasWantedFor, linkRelayFee } from '../lib/gas';
import { claimUrl, generateLinkKey } from '../lib/linkkey';
import { envelopesBy, getRealmConfig, type RealmConfig } from '../lib/realm';
import { getTx } from '../lib/rpc';
import { allRecords, finishRecord, forgetRecord, upsertRecord, type LinkRecord } from '../lib/store';
import { createdEnvelopeId } from '../lib/txresult';
import { parseGnot } from '../lib/ugnot';
import { byteLength, isMobile, memoOk, sleepUnlessAborted } from '../lib/util';
import { WalletError } from '../lib/wallet';
import type { PageCtx } from '../router';
import {
  amountEntry,
  fmtPlain,
  addDescribedBy,
  bdRow,
  errorExtra,
  focusTitle,
  amountPlaceholder,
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
  navLink,
  notice,
  pageHead,
  qrCode,
  requireAccount,
  shareButton,
  statusBox,
  txLine,
  walletPanel,
  withLink,
} from '../ui/components';
import { h, mount } from '../ui/dom';

const MEMO_MAX = 140;

interface Result {
  saved: boolean;
  link: string;
  id: number;
  amount: bigint;
  memo: string;
  txHash: string;
}

const state: { amount: string; memo: string; hours: number; result: Result | null } = {
  amount: '',
  memo: '',
  hours: 168,
  result: null,
};

/**
 * A send started on an earlier visit must not put its result over a later form.
 */
let generation = 0;

export default function send(ctx: PageCtx) {
  generation += 1;
  state.amount = '';
  state.memo = '';
  state.hours = 168;
  state.result = null;
  ctx.setTitle(t('send.title'));
  const root = h('div', { class: 'page page-send' });
  const draw = () => mount(root, state.result ? resultView(ctx, state.result, draw) : formView(ctx, draw));
  draw();
  return root;
}

function formView(ctx: PageCtx, redraw: () => void): HTMLElement {
  const c = cfg();
  let rc: RealmConfig | null = null;
  let gasFee = fallbackGasFee(c, gasWantedFor(c, 'CreateLink'));
  /** The chain's gas price (null until read / unreadable): raises the relay fee when gas is high. */
  let gasPrice: string | null = null;
  const status = statusBox();

  const amountInput = h('input', {
    type: 'text',
    inputmode: 'decimal',
    autocomplete: 'off',
    placeholder: amountPlaceholder(),
    class: 'input input-amount',
    value: state.amount,
  });
  const amountField = amountEntry({
    label: t('send.amount'),
    input: h('div', { class: 'amount-wrap' }, amountInput, h('span', { class: 'amount-unit', 'aria-hidden': 'true' }, 'GNOT')),
    control: amountInput,
    maxAmount: () => rc?.maxAmount,
    id: fieldId('amount'),
    // Quick amounts are buttons, not a description of the field: a labelled group, not the hint.
    extra: h('div', { class: 'chips', role: 'group', 'aria-label': t('send.quickAmounts') }, ...['1', '5', '10', '25'].map((v) =>
      button(`${v} GNOT`, () => {
        amountInput.value = v;
        state.amount = v;
        update();
      }, 'chip'),
    )),
  });

  const memoInput = h('textarea', { class: 'input', rows: 2, placeholder: t('send.notePlaceholder'), value: state.memo });
  // Not a live region (it would speak on every key): read with the field; going over the limit is announced as its error.
  const counter = h('span', { class: 'counter', id: fieldId('memo-count') });
  const memoField = field({ label: t('send.note'), input: memoInput, id: fieldId('memo'), hint: t('send.noteHint'), extra: counter });
  addDescribedBy(memoInput, counter.id);

  const expiryName = fieldId('expiry');
  const expiryOpts = [
    { hours: 24, label: t('send.expiry1d') },
    { hours: 168, label: t('send.expiry7d') },
    { hours: 720, label: t('send.expiry30d') },
  ];
  let pickedExpiry = false;
  const segments = h('div', { class: 'segments' });
  const renderExpiry = (settings?: RealmConfig) => {
    const options = [...expiryOpts];
    const hours = settings?.defaultExpiryHours;
    if (hours && !options.some((o) => o.hours === hours)) {
      options.push({ hours, label: hours === 1 ? t('send.expiryHour') : t('send.expiryHours', { n: hours }) });
      options.sort((a, b) => a.hours - b.hours);
    }
    mount(segments, ...options.map((o) => {
      const id = fieldId('exp');
      const input = h('input', { type: 'radio', name: expiryName, id, value: String(o.hours),
        checked: state.hours === o.hours, disabled: !!settings && o.hours > settings.maxExpiryHours, class: 'seg-input' });
      input.addEventListener('change', () => {
        pickedExpiry = true;
        state.hours = o.hours;
        update();
      });
      return h('span', { class: 'segment' }, input, h('label', { for: id }, o.label));
    }));
  };
  renderExpiry();
  const expiryGroup = h(
    'fieldset',
    { class: 'field segmented' },
    h('legend', { class: 'field-label' }, t('send.expiry')),
    segments,
    h('p', { class: 'field-hint' }, t('send.expiryHint')),
  );

  // Rebuilt on every key: deliberately not a live region.
  const key = generateLinkKey();
  const emoji = h('p', { class: 'help', hidden: true }, t('send.emoji'));
  const costs = costPreview(ctx.signal, () => {
    const amount = amountValue();
    if (!rc || rc.paused || amount === null || !memoOk(memoInput.value, MEMO_MAX)) return null;
    const fee = linkRelayFee(rc.minFee, gasPrice);
    return { func: 'CreateLink', send: amount + fee, args: [key.pubKeyHex, String(fee), String(state.hours), memoInput.value] };
  }, () => {
    const amount = amountValue();
    const fee = rc ? linkRelayFee(rc.minFee, gasPrice) : null;
    const raised = rc && fee !== null && fee > rc.minFee;
    return [
      bdRow(t('send.bd.recipient'), amount !== null ? gnot(amount, 'amount', true) : '—'),
      bdRow(t('send.bd.fee'), fee !== null ? gnot(fee, 'amount', true) : '…', 'bd-sub',
        raised && rc ? t('send.bd.feeRaised', { min: fmtPlain(rc.minFee) }) + ' ' + t('send.bd.feeNote') : t('send.bd.feeNote')),
    ];
  });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-lg btn-block' }, t('send.create'));
  const form = h(
    'form',
    { class: 'form', novalidate: true },
    amountField.el,
    memoField.el,
    emoji,
    expiryGroup,
    costs.el,
    submit,
    status.el,
  );

  const pausedNote = h('div');

  /**
   * Amount errors appear when the field is left (or on submit), not while a
   * half-typed number is still being entered; once shown they follow the
   * typing until the amount is fine again.
   */
  let amountTouched = state.amount !== '';
  const amountValue = (): bigint | null => {
    const r = parseGnot(amountInput.value);
    const fail = (msg: string | null) => {
      amountField.setError(amountTouched ? msg : null);
      return null;
    };
    if (!r.ok) return fail(r.error === 'empty' ? null : t(`amount.err.${r.error}`));
    if (rc && r.ugnot < rc.minAmount) return fail(t('send.err.min', { min: fmtPlain(rc.minAmount) }));
    if (rc && r.ugnot > rc.maxAmount) return fail(t('send.err.max', { max: fmtPlain(rc.maxAmount) }));
    amountField.setError(null);
    amountTouched = false;
    return r.ugnot;
  };

  const update = () => {
    state.amount = amountInput.value;
    state.memo = memoInput.value;
    const bytes = byteLength(memoInput.value);
    counter.textContent = t('send.noteCounter', { n: bytes, max: MEMO_MAX });
    counter.classList.toggle('is-over', bytes > MEMO_MAX);
    memoField.setError(memoError(memoInput.value, MEMO_MAX));
    emoji.hidden = !/[\u{10000}-\u{10ffff}]/u.test(memoInput.value);
    costs.update();
  };
  amountInput.addEventListener('input', update);
  amountInput.addEventListener('blur', () => {
    amountTouched = true;
    update();
  });
  memoInput.addEventListener('input', update);

  let readVersion = 0;
  const loadRc = async () => {
    const version = ++readVersion;
    const [r, price] = await Promise.all([getRealmConfig(c), currentGasPrice(c)]);
    if (version !== readVersion || ctx.signal.aborted) return;
    const gas = gasWantedFor(c, 'CreateLink');
    gasPrice = price;
    gasFee = (price ? gasFeeFromPrice(gas, price) : null) ?? fallbackGasFee(c, gas);
    if (!pickedExpiry || state.hours > r.maxExpiryHours) {
      state.hours = r.defaultExpiryHours;
      pickedExpiry = false;
    }
    if (rc?.defaultExpiryHours !== r.defaultExpiryHours || rc.maxExpiryHours !== r.maxExpiryHours) renderExpiry(r);
    rc = r;
    mount(pausedNote, r.paused ? h('div', { class: 'status status-warn', role: 'alert' }, h('div', { class: 'status-body' }, h('p', null, t('send.paused')))) : null);
    submit.disabled = r.paused;
    update();
  };
  void loadRc().catch((e) => {
    if (!ctx.signal.aborted && readVersion === 1) status.set('error', errorText(e), errorExtra(e));
  });

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!form.contains(submit) || submit.disabled) return;
    void busy(submit, async () => {
      status.clear();
      amountTouched = true;
      update();
      const shown = { hours: state.hours, amount: amountInput.value, memo: memoInput.value,
        fee: rc ? linkRelayFee(rc.minFee, gasPrice) : null, gasFee };
      try {
        await loadRc();
      } catch {
        status.set('error', t('send.err.noConfig'));
        return;
      }
      if (ctx.signal.aborted || !rc || rc.paused) return;
      const fee = linkRelayFee(rc.minFee, gasPrice);
      if (shown.hours !== state.hours || shown.amount !== amountInput.value || shown.memo !== memoInput.value
          || shown.fee !== fee || shown.gasFee !== gasFee) {
        status.set('warn', t('send.err.changed'));
        return;
      }
      amountTouched = true;
      const amount = amountValue();
      if (amount === null) {
        if (!amountInput.value.trim()) amountField.setError(t('amount.err.empty'));
        amountInput.focus();
        return;
      }
      if (!memoOk(memoInput.value, MEMO_MAX)) {
        memoInput.focus();
        return;
      }
      await createLink(ctx, key, costs, fee, amount, memoInput.value, state.hours, status, form, redraw,
        (networkFee) => shown.gasFee === networkFee && shown.hours === state.hours &&
          shown.amount === amountInput.value && shown.memo === memoInput.value, loadRc);
    });
  });

  update();
  const formCard = card(walletPanel(ctx.signal), form);
  // Phones can't send (Adena is a desktop extension): the notice comes first and the
  // form stays folded away unless the person asks for it.
  let mobileNote: HTMLElement | null = null;
  if (isMobile()) {
    formCard.hidden = true;
    formCard.id = 'send-form';
    const show = button(t('send.mobileShowForm'), () => {
      formCard.hidden = false;
      show.setAttribute('aria-expanded', 'true');
      show.hidden = true;
      amountInput.focus();
    }, 'btn btn-secondary btn-small', { 'aria-expanded': 'false', 'aria-controls': 'send-form' });
    mobileNote = notice('info', h('p', null, t('send.mobileNotice')), h('div', null, show));
  }
  return h(
    'div',
    null,
    pageHead(t('send.title'), t('send.lead')),
    mobileNote,
    pausedNote,
    formCard,
    h('p', { class: 'fine-print' }, t('send.finePrint')),
  );
}

async function createLink(
  ctx: PageCtx,
  key: ReturnType<typeof generateLinkKey>,
  costs: ReturnType<typeof costPreview>,
  fee: bigint,
  amount: bigint,
  memo: string,
  hours: number,
  status: ReturnType<typeof statusBox>,
  form: HTMLFormElement,
  redraw: () => void,
  reviewed: (networkFee: bigint) => boolean,
  reload: () => Promise<void>,
): Promise<void> {
  const c = cfg();
  const gen = generation;
  let account: { address: string };
  try {
    status.set('busy', t('send.st.connecting'));
    account = await requireAccount();
  } catch (e) {
    status.set('error', errorText(e), errorExtra(e));
    return;
  }

  if (ctx.signal.aborted) return;
  if (!await costs.review(account.address)) {
    status.set('warn', t('cost.review'));
    return;
  }
  const record: LinkRecord = {
    id: null,
    pubKeyHex: key.pubKeyHex,
    seedHex: key.seedHex,
    amount: amount.toString(),
    fee: fee.toString(),
    memo,
    sender: account.address,
    created: Date.now(),
    expiresHours: hours,
    chainId: c.chainId,
    realmPath: c.realmPath,
  };
  let staged = false;

  status.set('busy', t('send.st.approve'));
  let tx: { hash: string; deliverTx?: unknown };
  try {
    tx = await wallet().call(account.address, 'CreateLink', [key.pubKeyHex, fee.toString(), String(hours), memo], amount + fee, ctx.signal, (networkFee) => {
      if (!costs.current() || !reviewed(networkFee)) return false;
      // Save immediately before signing so a delayed result can be resolved.
      upsertRecord(record);
      staged = true;
      return true;
    });
  } catch (e) {
    if (staged) forgetRecord(key.pubKeyHex);
    if (e instanceof WalletError && e.kind === 'reviewChanged') {
      try {
        await reload();
        status.set('warn', t('send.err.changed'));
      } catch {
        status.set('error', t('send.err.noConfig'));
      }
      return;
    }
    status.set('error', errorText(e), errorExtra(e));
    return;
  }

  // Once submitted, this form can only read the result.
  mount(form, status.el);
  const resolve = async (attempts: number): Promise<void> => {
    status.set('busy', t('send.st.finding'));
    const id = await findEnvelopeId(tx.hash, tx.deliverTx, account.address, key.pubKeyHex, attempts, ctx.signal)
      ?? allRecords().find(r => r.pubKeyHex === key.pubKeyHex)?.id ?? null;
    const saved = finishRecord({ ...record, txHash: tx.hash || undefined, id });
    if (ctx.signal.aborted || gen !== generation) return;
    if (id === null) {
      const retry = button(t('send.st.retry'), () => void busy(retry, () => resolve(1)), 'btn btn-primary btn-small');
      status.set('warn', t(saved ? 'send.st.idUnknown' : 'send.st.temporary'),
        h('div', null, tx.hash ? txLine(tx.hash) : null,
          h('div', { class: 'btn-row' }, retry, navLink('/mine', t('nav.mine'), 'btn btn-secondary btn-small'))));
      retry.focus();
      return;
    }
    state.result = {
      saved, id, link: claimUrl(location.origin, { id, seedHex: key.seedHex }, c.chainId),
      amount, memo, txHash: tx.hash,
    };
    redraw();
    focusTitle();
  };
  await resolve(6);
}

/** Return value / Created event first, then the tx from RPC, then EnvelopesBy. */
async function findEnvelopeId(hash: string, deliverTx: unknown, sender: string, pubKeyHex: string, attempts: number, signal: AbortSignal): Promise<number | null> {
  const c = cfg();
  const direct = createdEnvelopeId(deliverTx, c.realmPath);
  if (direct !== null) return direct;
  const deadline = Date.now() + 15_000;
  if (hash && !signal.aborted) {
    try {
      const r = await getTx(c, hash);
      const fromTx = createdEnvelopeId(r.tx_result, c.realmPath);
      if (fromTx !== null) return fromTx;
    } catch {
      /* fall through */
    }
  }
  for (let attempt = 0; attempt < attempts && !signal.aborted && Date.now() < deadline; attempt++) {
    try {
      const list = await envelopesBy(c, sender);
      const mine = list.find((e) => e.kind === 'link' && e.sender === sender && e.key === pubKeyHex);
      if (mine) return mine.id;
    } catch {
      /* retry */
    }
    if (attempt + 1 < attempts) await sleepUnlessAborted(1500, signal);
  }
  return null;
}

function resultView(ctx: PageCtx, r: Result, redraw: () => void): HTMLElement {
  ctx.setTitle(t('send.res.title'));
  const linkInput = h('input', { type: 'text', readonly: true, class: 'input mono link-input', value: r.link, 'aria-label': t('send.res.linkLabel') });
  linkInput.addEventListener('focus', () => linkInput.select());
  const share = shareButton({ title: 'Flick', text: t('send.res.shareText', { amount: fmt(r.amount) }), url: r.link });
  return h(
    'div',
    { class: 'result' },
    celebrate(),
    pageHead(t('send.res.title'), [t('send.res.lead', { amount: fmt(r.amount) })], t('send.res.eyebrow')),
    card(
      h('div', { class: 'link-box' }, linkInput),
      h('div', { class: 'btn-row' }, copyButton(r.link, t('send.res.copy'), 'btn btn-primary btn-lg'), share),
      h('div', { class: 'warning', role: 'note' }, h('strong', null, t('send.res.warnTitle')), ' ', t('send.res.warn')),
      h('figure', { class: 'qr-wrap' }, qrCode(r.link, t('send.res.qrLabel')), h('figcaption', null, t('send.res.qrCaption'))),
      r.memo ? h('p', { class: 'memo-line' }, t('send.res.note'), ' ', h('q', { class: 'memo' }, r.memo)) : null,
      r.txHash ? txLine(r.txHash) : null,
    ),
    h('ul', { class: 'after-list' },
      h('li', null, withLink(t('send.res.cancelHint'), 'mine', navLink('/mine', t('nav.mine'), 'inline-link'))),
      h('li', null, r.saved ? t('send.res.savedLocal') : t('send.res.notSaved'))),
    h('div', { class: 'btn-row' },
      button(t('send.res.another'), () => {
        state.result = null;
        state.amount = '';
        state.memo = '';
        ctx.setTitle(t('send.title'));
        redraw();
        // The button is gone with the old view: continue from the new form's title.
        focusTitle();
      }, 'btn btn-secondary')),
  );
}
