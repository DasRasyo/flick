// Post-build guard: fails the build if the production bundle contains the
// dev-only test wallet hook, inline scripts/styles, or remote resources.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { cspString, securityHeaders, validateConfig } from './csp.mjs';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const files = [];
const walk = (d) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
};
walk(dist);

const problems = [];
for (const f of files) {
  if (!/\.(js|html|css)$/.test(f)) continue;
  const s = readFileSync(f, 'utf8');
  if (s.includes('__FLICK_TEST_WALLET__')) problems.push(`${f}: contains the dev-only test wallet hook`);
  if (f.endsWith('.html')) {
    if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(s)) problems.push(`${f}: inline <script>`);
    if (/<style[\s>]/i.test(s) || /\sstyle=/i.test(s)) problems.push(`${f}: inline style`);
    if (/<(script|link)[^>]+(src|href)="https?:\/\//i.test(s)) problems.push(`${f}: remote script/stylesheet`);
    if (!s.includes('http-equiv="Content-Security-Policy"')) problems.push(`${f}: missing CSP meta`);
  }
  if (f.endsWith('.css') && /@import\s+url\(\s*['"]?https?:/i.test(s)) problems.push(`${f}: remote CSS import`);
}
// The shipped config must be covered by the shipped CSP (FLICK_CONFIG builds).
try {
  const cfg = JSON.parse(readFileSync(join(dist, 'config.json'), 'utf8'));
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const csp = (html.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/) || [])[1] || '';
  const connect = (csp.match(/connect-src ([^;]+)/) || [])[1]?.split(/\s+/) ?? [];
  for (const f of ['rpcUrl', 'serverUrl']) {
    const o = new URL(cfg[f]).origin;
    if (!connect.includes(o)) problems.push(`dist/config.json ${f} origin ${o} is not in the CSP connect-src (${connect.join(' ')})`);
  }
  // The meta CSP must be exactly the policy derived from the shipped config
  // (catches a dist/config.json swapped or edited after the build).
  validateConfig(cfg, 'dist/config.json');
  const want = cspString({ meta: true }, cfg);
  if (csp !== want) problems.push(`index.html CSP meta does not match dist/config.json:\n  got:  ${csp}\n  want: ${want}`);
  // dist/_headers (Netlify / Cloudflare Pages) must carry the same policy (+ frame-ancestors).
  try {
    const h = readFileSync(join(dist, '_headers'), 'utf8');
    const line = (h.match(/^\s*Content-Security-Policy: (.*)$/m) || [])[1];
    if (line !== securityHeaders(cfg)['Content-Security-Policy']) problems.push('dist/_headers CSP does not match dist/config.json');
  } catch (e) {
    problems.push(`dist/_headers: ${e.message}`);
  }
} catch (e) {
  problems.push(`dist/config.json: ${e.message}`);
}
// Vercel reads vercel.json before the build, so a CSP there would be stale (previous build's network).
try {
  const vercel = JSON.parse(readFileSync(join(dist, '..', 'vercel.json'), 'utf8'));
  for (const rule of vercel.headers ?? []) {
    for (const h of rule.headers ?? []) {
      if (String(h.key).toLowerCase() === 'content-security-policy') problems.push(`vercel.json: must not set Content-Security-Policy (source ${rule.source}); the <meta> CSP applies on Vercel`);
    }
  }
} catch (e) {
  problems.push(`vercel.json: ${e.message}`);
}
for (const f of readdirSync(dist)) {
  if (/^config\..+\.json$/.test(f)) problems.push(`dist/${f}: per-network config files must not be shipped`);
}

if (problems.length) {
  console.error('dist check failed:\n' + problems.join('\n'));
  process.exit(1);
}
console.log(`dist check ok (${files.length} files)`);
