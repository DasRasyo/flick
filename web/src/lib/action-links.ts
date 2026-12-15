import { normalizePath } from '../router';

// Only these routes carry a payment, a claim or a chat action. A query parameter
// must never turn a previously issued testnet link into a mainnet action.
const actions = ['/pay', '/c', '/confirm', '/link'] as const;
type Action = typeof actions[number];

export function actionPath(chainId: string, action: Action): string {
  return chainId === 'gnoland-1' ? '/mainnet' + action : action;
}

export const originalOrigin = 'https://flick.conqueror.dev';
export const onyxOrigin = 'https://flick-onyx.conqueror.dev';

export function wasOnyxSite(origin: string, chainId: string): boolean {
  return origin === originalOrigin && chainId === 'gnoland-1';
}

// Resolve before loading a page. Other deployments never forward private
// fragments to Flick's hosted testnet. Unknown/mismatched paths get a 404.
export function resolveRoute(url: URL, chainId: string): { path: string } | { redirect: string } {
  const path = normalizePath(url.pathname);
  for (const action of actions) {
    if (path === actionPath(chainId, action)) return { path: action };
    if (path !== action) continue;
    if (!wasOnyxSite(url.origin, chainId)) return { path: '' };
    // Early bots used query parameters. Keep their tokens out of the new
    // origin's request URL. Existing fragment links already have priority.
    if (action === '/link' || action === '/confirm') {
      return { redirect: onyxOrigin + action + (url.hash || (url.search ? '#' + url.search.slice(1) : '')) };
    }
    return { redirect: onyxOrigin + action + url.search + url.hash };
  }
  return { path };
}
