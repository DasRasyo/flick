// Single source of truth for the Content-Security-Policy and security headers.
// connect-src is derived from the build's config file (rpcUrl, serverUrl) plus
// the optional FLICK_CONNECT_SRC env var (space-separated origins), so the
// policy always matches the network the build is configured for.
//
// The config file is public/config.json, or the file named by FLICK_CONFIG
// (path relative to web/, e.g. FLICK_CONFIG=public/config.onyx.json); the build
// copies that file to dist/config.json (scripts/use-config.mjs).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join, relative } from 'node:path';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Absolute path of the config file this build uses. */
export function configPath(env = process.env) {
  const p = (env.FLICK_CONFIG ?? '').trim();
  if (!p) return join(root, 'public', 'config.json');
  return isAbsolute(p) ? p : join(root, p);
}

/** Path for messages, relative to web/. */
export function configName(env = process.env) {
  return relative(root, configPath(env)) || configPath(env);
}

/**
 * Checks the fields the build depends on and refuses unfilled example files
 * ("<deployer g1 address>", "<your-domain>"), so a placeholder can never ship.
 */
export function validateConfig(cfg, name = 'config') {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`${name}: must be a JSON object`);
  const text = JSON.stringify(cfg);
  if (/[<>]/.test(text)) throw new Error(`${name}: still contains a placeholder like "<…>"; fill it in first`);
  if (!['dev', 'onyx', 'mainnet'].includes(cfg.network)) throw new Error(`${name}: "network" must be dev, onyx or mainnet`);
  for (const f of ['chainId', 'rpcUrl', 'realmPath', 'serverUrl', 'gnowebUrl']) {
    if (typeof cfg[f] !== 'string' || !cfg[f].trim()) throw new Error(`${name}: "${f}" is required`);
  }
  for (const f of ['rpcUrl', 'serverUrl', 'gnowebUrl']) {
    let u;
    try {
      u = new URL(cfg[f]);
    } catch {
      throw new Error(`${name}: "${f}" is not a URL`);
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${name}: "${f}" must be http(s)`);
    if (cfg.network !== 'dev' && u.protocol !== 'https:') throw new Error(`${name}: "${f}" must be https on ${cfg.network}`);
  }
  if (!/^gno\.land\/r\/[a-z0-9_\/]+$/.test(cfg.realmPath)) throw new Error(`${name}: bad "realmPath"`);
  return cfg;
}

export function readConfig(env = process.env) {
  const name = configName(env);
  let raw;
  try {
    raw = readFileSync(configPath(env), 'utf8');
  } catch (e) {
    throw new Error(`${name}: cannot read (${e.code ?? e.message})`);
  }
  return validateConfig(JSON.parse(raw), name);
}

function origin(u) {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
}

export function connectSources(cfg = readConfig(), extra = process.env.FLICK_CONNECT_SRC ?? '') {
  const set = new Set(["'self'"]);
  for (const u of [cfg.rpcUrl, cfg.serverUrl]) {
    const o = origin(u);
    if (o) set.add(o);
  }
  for (const e of extra.split(/\s+/).filter(Boolean)) {
    const o = origin(e);
    if (o) set.add(o);
  }
  return [...set];
}

/** @param {{ meta?: boolean }} opts meta=true drops directives browsers ignore in <meta>. */
export function cspString(opts = {}, cfg = readConfig()) {
  const d = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connectSources(cfg).join(' ')}`,
    "frame-src " + new URL(cfg.serverUrl).origin,
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "worker-src 'none'",
  ];
  if (!opts.meta) d.push("frame-ancestors 'none'");
  return d.join('; ');
}

export function securityHeaders(cfg = readConfig()) {
  return {
    'Content-Security-Policy': cspString({}, cfg),
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Strict-Transport-Security': 'max-age=31536000',
  };
}
