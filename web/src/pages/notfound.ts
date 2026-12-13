import { t } from '../i18n';
import type { PageCtx } from '../router';
import { card, logoMark, navLink, pageHead } from '../ui/components';
import { h } from '../ui/dom';

export default function notFound(ctx: PageCtx) {
  ctx.setTitle(t('nf.title'));
  return h(
    'div',
    { class: 'page page-404' },
    h('div', { class: 'nf-art', 'aria-hidden': 'true' }, logoMark(96)),
    pageHead(t('nf.title'), t('nf.text')),
    card(h('div', { class: 'btn-row' }, navLink('/', t('common.home'), 'btn btn-primary'), navLink('/send', t('home.ctaSend'), 'btn btn-secondary'))),
  );
}
