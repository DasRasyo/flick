/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { parseConfig } from './src/lib/config.ts';
// @ts-expect-error plain ESM helper shared with scripts/sync-csp.mjs
import { cspString, configPath, readConfig } from './scripts/csp.mjs';

/** Injects the CSP <meta> into the built index.html (not in dev: Vite's HMR needs ws:). */
function cspMeta(): Plugin {
  return {
    name: 'flick-csp-meta',
    apply: 'build',
    buildStart() {
      parseConfig(readConfig());
    },
    transformIndexHtml(html) {
      const csp = (cspString as (o: { meta: boolean }) => string)({ meta: true });
      return html.replace('<!--CSP-->', `<meta http-equiv="Content-Security-Policy" content="${csp}" />`);
    },
  };
}

/** `FLICK_CONFIG=public/config.onyx.json npm run dev` serves that file as /config.json. */
function devConfig(): Plugin {
  return {
    name: 'flick-dev-config',
    apply: 'serve',
    configureServer(server) {
      const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
      if (!env.FLICK_CONFIG) return;
      server.middlewares.use('/config.json', (_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.setHeader('cache-control', 'no-store');
        res.end(readFileSync((configPath as () => string)(), 'utf8'));
      });
    },
  };
}

/**
 * Social previews need absolute URLs: with FLICK_PUBLIC_URL=https://flick.example
 * at build time, og:url and og:image become absolute. Unset → left relative.
 */
export function absolutizeOg(html: string, publicUrl: string | undefined): string {
  if (!publicUrl) return html;
  let u: URL;
  try {
    u = new URL(publicUrl);
  } catch {
    throw new Error(`FLICK_PUBLIC_URL is not a URL: ${publicUrl}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('FLICK_PUBLIC_URL must be http(s)');
  const base = u.origin + u.pathname.replace(/\/+$/, '');
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return html.replace(/(<meta property="og:(?:url|image)" content=")\/([^"]*)"/g, (_m, pre: string, rest: string) => `${pre}${esc(base)}/${rest}"`);
}

function ogAbsolute(): Plugin {
  return {
    name: 'flick-og-absolute',
    transformIndexHtml(html) {
      return absolutizeOg(html, (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.FLICK_PUBLIC_URL);
    },
  };
}

export default defineConfig({
  plugins: [cspMeta(), ogAbsolute(), devConfig()],
  build: {
    target: 'es2022',
    sourcemap: false,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
  },
  server: { host: '127.0.0.1', port: 5173 },
  preview: { host: '127.0.0.1', port: 4173 },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
