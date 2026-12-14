import { cfg } from '../env';
import { t } from '../i18n';
import { explorerTxLink, gnowebRealmUrl, telegramGroupUrl } from '../lib/config';
import { getStats } from '../lib/realm';
import { isMobile } from '../lib/util';
import type { PageCtx } from '../router';
import { communityLinks, extLink, fmt, navLink } from '../ui/components';
import { h, mount, svg } from '../ui/dom';

function receipt(): HTMLElement | null {
  const c = cfg();
  const demo = c.demoClaim;
  if (!demo) return null;
  const local = c.network === 'dev';
  const url = explorerTxLink(c, demo.hash);
  const row = (label: string, value: string) => h('div', null, h('dt', null, label), h('dd', null, value));
  const dialog = h('dialog', { class: 'receipt', 'aria-labelledby': 'receipt-title' });
  const trigger = h('button', { class: 'receipt-button', type: 'button', 'aria-haspopup': 'dialog',
    onClick: () => dialog.showModal() }, icon('receipt'), t(local ? 'home.localReceipt' : 'home.receipt'), icon('arrow'));
  dialog.append(
    h('button', { type: 'button', class: 'close-receipt', 'aria-label': t('home.close'), onClick: () => dialog.close() }, '×'),
    h('p', { class: 'receipt-kicker' }, t(`net.${c.network}`), ' · ', t('home.record')),
    h('h2', { id: 'receipt-title' }, fmt(BigInt(demo.amount)), ' GNOT'),
    h('p', { class: 'received' }, '✓ ', t('home.delivered')),
    ...(demo.startBalance === '0' ? [h('p', { class: 'receipt-start' }, t('home.started'), h('strong', null, '0 GNOT'))] : []),
    h('p', { class: 'receipt-gas' }, t('home.recipientFee'), h('strong', null, '0 GNOT')),
    h('p', null, t('home.relayNote')),
    h('dl', null, row(t('home.block'), `${demo.height} · Flick #${demo.id}`), row(t('home.recipient'), demo.to),
      row(t('home.relayer'), demo.relayer), row(t('home.tx'), demo.hash)),
    local ? h('p', { class: 'help' }, t('home.localNote')) :
      extLink(url ?? `${c.rpcUrl}/block_results?height=${demo.height}`, t(url ? 'home.viewTx' : 'home.viewBlock'), 'btn btn-primary'),
  );
  const proof = h('div', { class: 'proof' }, trigger, dialog);
  if (new URLSearchParams(location.search).get('demo') === 'claim') {
    requestAnimationFrame(() => { if (dialog.isConnected && !dialog.open) dialog.showModal(); });
  }
  return proof;
}

const ICONS: Record<'link' | 'chat' | 'plane' | 'arrow' | 'receipt' | 'clock', string> = {
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  receipt: 'M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21ZM9 8h6M9 12h4',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0zM12 6v6l4 2',
  link: 'M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1.5 1.5M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1.5-1.5',
  chat: 'M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4 3v-3H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM8 11h.01M12 11h.01M16 11h.01',
  plane: 'M21 3 3 10.5l7 2.5 2.5 7L21 3zM10 13l5-5',
};

function icon(name: keyof typeof ICONS): SVGElement {
  return svg('svg', { viewBox: '0 0 24 24', width: '24', height: '24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' },
    svg('path', { d: ICONS[name] }));
}

function way(name: 'link' | 'chat' | 'plane', title: string, text: string): HTMLElement {
  const cls = 'btn btn-secondary';
  const invite = name === 'chat' ? cfg().discordInviteUrl : telegramGroupUrl(cfg());
  const action = name === 'link' ? navLink('/send', t('home.ctaSend'), cls)
    : invite ? extLink(invite, t(name === 'chat' ? 'common.addDiscord' : 'common.addTelegram'), cls) : null;
  const example = { link: 'One link · One claim', chat: '/flick @sam 1', plane: '/flick 1' }[name];
  return h('li', { class: `way way-${name}` },
    h('h3', null, h('span', { class: 'way-icon', 'aria-hidden': 'true' }, icon(name)), title),
    h('p', null, text),
    name === 'plane' && invite ? h('p', { class: 'telegram-access' }, t('common.telegramAccess')) : null,
    h('code', null, example), action);
}

function trust(title: string, text: string): HTMLElement {
  return h('details', { class: 'trust-item' }, h('summary', null, title), h('p', null, text));
}

export default function home(ctx: PageCtx) {
  ctx.setTitle('');
  const statsEl = h('div', { class: 'stats', 'aria-live': 'polite' }, h('p', { class: 'stats-loading' }, t('home.statsLoading')));

  void getStats(cfg())
    .then((s) => {
      if (ctx.signal.aborted) return;
      const stat = (value: string, label: string) => h('div', { class: 'stat' }, h('dt', { class: 'stat-label' }, label), h('dd', { class: 'stat-value' }, value));
      mount(
        statsEl,
        h('dl', { class: 'stats-grid' },
          stat(fmt(s.delivered), t('home.stat.delivered')),
          stat(String(s.deliveries), t('home.stat.deliveries')),
          stat(String(s.open), t('home.stat.open')),
          stat(String(s.senders), t('home.stat.senders')),
          stat(String(s.handles), t('home.stat.handles')),
        ),
        h('p', { class: 'stats-note' }, t('home.statsLive'), ' ', extLink(gnowebRealmUrl(cfg()), t('home.statsSource'), 'inline-link')),
      );
    })
    .catch(() => {
      if (!ctx.signal.aborted) mount(statsEl, h('p', { class: 'stats-loading' }, t('home.statsUnavailable')));
    });

  const add = communityLinks('btn btn-secondary btn-lg');
  return h(
    'div',
    { class: 'home' },
    h(
      'section',
      { class: 'hero' },
      h('div', { class: 'hero-text' },
        h('p', { class: 'eyebrow' }, h('span', { class: 'eyebrow-dot' }), t('home.eyebrow')),
        h('h1', { tabindex: '-1' }, t('home.title'), ' ', h('span', null, t('home.layer')), ' ',
          h('span', { class: 'hero-network' }, t('home.network'))),
        h('p', { class: 'lead' }, t('home.lead')),
        h('div', { class: 'cta-row' },
          navLink('/send', [t('home.ctaSend'), icon('arrow')], 'btn btn-primary btn-lg'),
          navLink('/request', t('home.ctaRequest'), 'btn btn-secondary btn-lg')),
        isMobile() ? h('p', { class: 'hero-hint' }, t('home.mobileHint')) : null,
        h('p', { class: 'hero-foot' }, icon('clock'), t('home.heroFoot'))),
      h('div', { class: 'hero-art' },
        h('img', { src: '/first-flick.svg', width: 560, height: 438, alt: '', fetchpriority: 'high' }), receipt()),
    ),
    h('section', { class: 'section', 'aria-labelledby': 'ways-title' },
      h('h2', { id: 'ways-title' }, t('home.waysTitle')),
      h('p', { class: 'ways-lead' }, t('home.waysLead')),
      h('ul', { class: 'ways' },
        way('link', t('home.way.link.title'), t('home.way.link.text')),
        way('chat', t('home.way.discord.title'), t('home.way.discord.text')),
        way('plane', t('home.way.telegram.title'), t('home.way.telegram.text'))),
      h('div', { class: 'request-strip' },
        h('span', { class: 'way-icon', 'aria-hidden': 'true' }, icon('receipt')),
        h('div', null, h('h3', null, t('home.requestTitle')), h('p', null, t('home.requestText'))),
        navLink('/request', [t('home.ctaRequest'), icon('arrow')], 'btn btn-secondary'))),
    h('section', { class: 'section', 'aria-labelledby': 'how-title' },
      h('h2', { id: 'how-title' }, t('home.howTitle')),
      h('ol', { class: 'steps' },
        h('li', null, h('strong', null, t('home.how1.title')), ' ', t('home.how1.text')),
        h('li', null, h('strong', null, t('home.how2.title')), ' ', t('home.how2.text')),
        h('li', null, h('strong', null, t('home.how3.title')), ' ', t('home.how3.text')))),
    h('section', { class: 'section', 'aria-labelledby': 'trust-title' },
      h('h2', { id: 'trust-title' }, t('home.trustTitle')),
      h('div', { class: 'trust' },
        trust(t('home.trust1.title'), t('home.trust1.text')),
        trust(t('home.trust2.title'), t('home.trust2.text')),
        trust(t('home.trust3.title'), t('home.trust3.text')),
        trust(t('home.trust4.title'), t('home.trust4.text')))),
    h('section', { class: 'section', 'aria-labelledby': 'stats-title' },
      h('h2', { id: 'stats-title' }, t('home.statsTitle')),
      statsEl),
    h('section', { class: 'section cta-final' },
      h('h2', null, t('home.finalTitle')),
      h('p', null, t(add.length ? 'home.community' : 'home.communityLinks')),
      h('div', { class: 'cta-row' }, ...(add.length ? add : [
        navLink('/send', [t('home.ctaSend'), icon('arrow')], 'btn btn-primary btn-lg'),
        navLink('/request', t('home.ctaRequest'), 'btn btn-ghost btn-lg'),
      ])),
      telegramGroupUrl(cfg()) ? h('p', { class: 'telegram-access' }, t('common.telegramAccess')) : null),
  );
}
