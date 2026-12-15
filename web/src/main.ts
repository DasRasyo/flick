import './styles.css';
import { resolveRoute } from './lib/action-links';
import { cfg, initEnv } from './env';
import { t } from './i18n';
import { loadConfig, gnowebRealmUrl } from './lib/config';
import { normalizePath, type PageCtx, type PageFn, type Route } from './router';
import { communityLinks, extLink, initAnnouncer, logoMark, navLink } from './ui/components';
import { h, mount } from './ui/dom';

const routes: Route[] = [
  { path: '/', load: () => import('./pages/home') },
  { path: '/send', load: () => import('./pages/send') },
  { path: '/c', load: () => import('./pages/claim') },
  { path: '/request', load: () => import('./pages/request') },
  { path: '/pay', load: () => import('./pages/pay') },
  { path: '/confirm', load: () => import('./pages/confirm') },
  { path: '/link', load: () => import('./pages/link') },
  { path: '/mine', load: () => import('./pages/mine') },
];
const notFound = () => import('./pages/notfound');

const scheme = window.matchMedia('(prefers-color-scheme: dark)');
const themeKey = 'flick.theme';
function readTheme() {
  try {
    const value = localStorage.getItem(themeKey);
    if (value === 'light' || value === 'dark') return value;
  } catch { /* Storage may be disabled. */ }
  return 'system';
}
const theme = h('select', { class: 'theme', 'aria-label': t('nav.theme') },
  ...(['system', 'light', 'dark'] as const).map(value => h('option', { value }, t(`nav.${value}`))));
theme.value = readTheme();
function applyTheme() {
  document.documentElement.dataset.theme = theme.value === 'system' ? (scheme.matches ? 'dark' : 'light') : theme.value;
}
theme.addEventListener('change', () => {
  applyTheme();
  try { localStorage.setItem(themeKey, theme.value); } catch { /* Session only. */ }
});
scheme.addEventListener('change', applyTheme);
applyTheme();

const app = document.getElementById('app')!;
const header = h('header', { class: 'site-header' });
const main = h('main', { id: 'main', class: 'site-main', tabindex: '-1' });
const footer = h('footer', { class: 'site-footer' });

let current: AbortController | null = null;
let renderSeq = 0;
let ready = false;

function renderShell(): void {
  const path = normalizePath(location.pathname);
  const nav = (href: string, label: string) =>
    navLink(href, label, path === href ? 'nav-link is-active' : 'nav-link');
  mount(
    header,
    h(
      'a',
      {
        href: '#main',
        class: 'skip-link',
        // Changing the URL hash would re-route the page (and drop a claim secret in it): just move focus.
        onClick: (ev: Event) => {
          ev.preventDefault();
          main.focus();
          main.scrollIntoView();
        },
      },
      t('nav.skip'),
    ),
    h(
      'div',
      { class: 'header-inner' },
      navLink('/', [logoMark(30), h('span', { class: 'brand-name' }, 'Flick')], 'brand'),
      h('nav', { class: 'site-nav', 'aria-label': t('nav.label') }, nav('/send', t('nav.send')), nav('/request', t('nav.request')), nav('/mine', t('nav.mine'))),
      theme,
    ),
  );
  let netBadge: HTMLElement | null = null;
  try {
    const c = cfg();
    netBadge = h('span', { class: `net-badge net-${c.network}` }, t(`net.${c.network}`));
  } catch {
    /* config not loaded yet */
  }
  let realmLink: HTMLElement | null = null;
  let addLinks: HTMLElement[] = [];
  let telegramAccess: HTMLElement | null = null;
  try {
    realmLink = extLink(gnowebRealmUrl(cfg()), t('footer.realm'));
    addLinks = communityLinks('footer-add');
    // The home page already shows this notice beside the final invite buttons.
    if (cfg().telegramBotUrl && normalizePath(location.pathname) !== '/') {
      telegramAccess = h('p', { class: 'telegram-access' }, t('common.telegramAccess'));
    }
  } catch {
    /* config not loaded */
  }
  mount(
    footer,
    h(
      'div',
      { class: 'footer-inner' },
      h('p', { class: 'footer-brand' }, logoMark(18), ' Flick ', netBadge),
      h('p', { class: 'footer-tagline' }, t('footer.tagline')),
      h('p', { class: 'footer-links' },
        extLink('https://gno.land/', t('footer.networkCredit')), ' · ',
        extLink('/THIRD_PARTY_NOTICES.txt', t('footer.credits'))),
      h('p', { class: 'footer-trust' }, t('footer.trust')),
      h('p', { class: 'footer-links' }, realmLink, ' · ', navLink('/mine', t('nav.mine'))),
      addLinks.length ? h('p', { class: 'footer-links' }, ...addLinks.flatMap((a, i) => (i ? [' · ', a] : [a]))) : null,
      telegramAccess,
    ),
  );
}

async function render(): Promise<void> {
  if (!ready) return;
  const seq = ++renderSeq;
  current?.abort();
  const url = new URL(location.href);
  const target = resolveRoute(url, cfg().chainId);
  if ('redirect' in target) {
    location.replace(target.redirect);
    return;
  }
  const { path } = target;
  const abort = new AbortController();
  current = abort;
  renderShell();
  const route = routes.find((r) => r.path === path);
  let page: PageFn;
  try {
    page = (await (route ? route.load() : notFound())).default;
  } catch {
    if (seq !== renderSeq) return;
    mount(main, h('div', { class: 'card' }, h('p', null, t('common.loadFailed'))));
    return;
  }
  if (seq !== renderSeq || url.href !== location.href) return;
  const ctx: PageCtx = {
    url,
    signal: abort.signal,
    navigate: (p, replace) => go(p, replace),
    setTitle: (title) => {
      document.title = title ? `${title} · Flick` : `Flick · ${t('home.titleTag')}`;
    },
  };
  let content;
  try {
    content = await page(ctx);
  } catch (e) {
    content = h('div', { class: 'card' }, h('p', { role: 'alert' }, t('common.unexpected', { why: e instanceof Error ? e.message : String(e) })));
  }
  if (seq !== renderSeq) return;
  const network = cfg().network;
  const badge = network !== 'dev' && path !== '/'
    ? h('div', { class: 'page-network' }, h('span', { class: 'net-badge net-' + network }, t(`net.${network}`)))
    : null;
  mount(main, badge, content);
  window.scrollTo(0, 0);
  const h1 = main.querySelector<HTMLElement>('h1');
  // Move focus for screen readers on in-app navigation, not on first load.
  if (h1 && navigated) h1.focus({ preventScroll: true });
}

let navigated = false;
/** Path + query of the last rendered location (to spot hash-only changes). */
let lastPathQuery = location.pathname + location.search;

function go(path: string, replace = false): void {
  navigated = true;
  if (replace) history.replaceState(null, '', path);
  else history.pushState(null, '', path);
  lastPathQuery = location.pathname + location.search;
  void render();
}

document.addEventListener('click', (ev) => {
  const a = (ev.target as Element | null)?.closest?.('a[data-nav]') as HTMLAnchorElement | null;
  if (!a || ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
  const url = new URL(a.href);
  if (url.origin !== location.origin) return;
  ev.preventDefault();
  go(url.pathname + url.search + url.hash);
});

window.addEventListener('popstate', () => {
  const pq = location.pathname + location.search;
  // An in-page anchor (#main from the skip link) is not a route change: a re-render would wipe the page.
  // Other hash changes stay routes (/c#…, /confirm#i=…, /link#t=…).
  if (pq === lastPathQuery && location.hash === '#main') return;
  lastPathQuery = pq;
  navigated = true;
  void render();
});

async function boot(): Promise<void> {
  mount(app, header, main, footer);
  // The page-wide live region must exist before the first announcement.
  initAnnouncer();
  renderShell();
  try {
    const config = await loadConfig();
    const target = resolveRoute(new URL(location.href), config.chainId);
    if ('redirect' in target) {
      location.replace(target.redirect);
      return;
    }
    initEnv(config);
    ready = true;
  } catch (e) {
    mount(
      main,
      h('div', { class: 'card' }, h('h1', null, t('boot.configTitle')), h('p', { role: 'alert' }, t('boot.configError', { why: e instanceof Error ? e.message : String(e) }))),
    );
    return;
  }
  await render();
}

void boot();
