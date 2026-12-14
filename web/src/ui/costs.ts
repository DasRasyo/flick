import { cfg, onWalletChange, walletState } from '../env';
import { t } from '../i18n';
import { estimateCosts, increased, type Estimate, type PreviewCall } from '../lib/fees';
import { bdRow, button, gnot } from './components';
import { h, mount } from './dom';

/** Quote only the public call arguments. Never serialize a key pair or a link record. */
export function costPreview(signal: AbortSignal, call: () => PreviewCall | null, summary: () => HTMLElement[]) {
  const el = h('div', { class: 'cost-preview' });
  const breakdown = h('dl', { class: 'breakdown' });
  const note = h('div', { class: 'help', 'aria-live': 'polite' });
  el.append(breakdown, note);
  let timer: number | undefined;
  let pending: AbortController | undefined;
  let key = '';
  let quote: Estimate | null = null;
  const fallback = h('input', { type: 'checkbox' });
  const body = () => {
    const account = walletState.account;
    const spec = call();
    if (!account || account.chainId !== cfg().chainId || !spec) return '';
    return JSON.stringify({ caller: account.address, publicKey: account.publicKey, func: spec.func, args: spec.args, send: String(spec.send) });
  };
  function paint() {
    const spec = call();
    const rows = summary();
    if (spec) {
      const q = quote;
      rows.push(bdRow(t('send.bd.network'), q ? gnot(q.fee) : '—', 'bd-sub'),
        bdRow(t('send.bd.storage'), q ? gnot(q.deposit) : '—', 'bd-sub'));
      if (q?.refund || spec.func === 'Cancel') rows.push(bdRow(t('cost.refund'), q ? gnot(q.refund) : '—', 'bd-sub'));
      if (spec.func !== 'Cancel') rows.push(bdRow(t('send.bd.total'),
        q ? h('span', null, '≈ ', gnot(spec.send + q.fee + q.deposit)) : '—', 'bd-total'));
    }
    mount(breakdown, ...rows);
    breakdown.hidden = !rows.length;
  }
  function reset() {
    clearTimeout(timer);
    pending?.abort();
    fallback.checked = false;
    quote = null;
  }
  async function read(): Promise<Estimate | null> {
    clearTimeout(timer);
    pending?.abort();
    const controller = pending = new AbortController();
    const input = key;
    mount(note, t('cost.loading'));
    try {
      const result = await estimateCosts(input, AbortSignal.any([controller.signal, signal]));
      if (controller.signal.aborted || signal.aborted || input !== body()) return null;
      quote = result;
      paint();
      mount(note, t('cost.note'));
      return result;
    } catch {
      if (controller.signal.aborted || signal.aborted || input !== body()) return null;
      quote = null;
      fallback.checked = false;
      paint();
      mount(note, t('cost.unavailable'), ' ', button(t('common.retry'), () => void read(), 'btn-link'),
        h('p', null, h('label', null, fallback, ' ', t('cost.fallback'))));
      return null;
    }
  }
  function update(delay = 350) {
    const next = body();
    if (key !== next) {
      reset();
      key = next;
      mount(note, key ? t('cost.loading') : '');
      if (key) timer = window.setTimeout(() => void read(), delay);
    }
    paint();
  }
  onWalletChange(() => { if (el.isConnected) update(0); }, signal);
  signal.addEventListener('abort', reset);
  async function review(caller: string): Promise<boolean> {
    update();
    if (!key || signal.aborted || walletState.account?.address !== caller) return false;
    if (!quote && fallback.checked) return true;
    const shown = quote;
    const current = await read();
    return !!shown && !!current && !increased(shown, current);
  }
  return { el, update, review, current: () => key !== '' && key === body() && (!!quote || fallback.checked) };
}
