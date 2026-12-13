import { t } from '../i18n';
import { ServerError } from '../lib/server';
import { h, mount } from './dom';

// Isolate third-party verification from the wallet app and its link fragments.
export function verifyLink(api: string, container: HTMLElement, signal: AbortSignal): Promise<string> {
  const origin = new URL(api).origin;
  const failed = () => new ServerError(t('server.err.verifyUnavailable'), 503, 'turnstile_unavailable');
  if (origin === location.origin || signal.aborted) return Promise.reject(failed());
  return new Promise((resolve, reject) => {
    const frame = h('iframe', {
      class: 'link-challenge', title: t('link.checkTitle'), referrerpolicy: 'no-referrer',
      src: api + '/api/link/verify', tabindex: '-1',
    });
    const finish = (proof?: string) => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', cancel);
      frame.remove();
      if (proof) resolve(proof);
      else reject(failed());
    };
    const cancel = () => finish();
    const receive = (ev: MessageEvent) => {
      if (ev.origin !== origin || ev.source !== frame.contentWindow || ev.data?.type !== 'flick-turnstile') return;
      const value = ev.data.proof;
      if (value === 'interactive') {
        clearTimeout(timer);
        timer = window.setTimeout(cancel, 150_000);
        frame.classList.add('is-visible');
        frame.tabIndex = 0;
        frame.scrollIntoView({ block: 'nearest' });
        frame.focus({ preventScroll: true });
      } else {
        finish(typeof value === 'string' && value.length <= 2048 ? value : undefined);
      }
    };
    let timer = window.setTimeout(cancel, 18_000);
    window.addEventListener('message', receive);
    signal.addEventListener('abort', cancel, { once: true });
    mount(container, frame);
  });
}
