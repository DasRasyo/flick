// The sender-side one-time link key (ed25519). This is NOT a wallet: it can
// only sign the claim message of one envelope. Its 32-byte seed lives only in
// the link fragment (after '#').

import { normalizePath } from '../router';
import { actionPath, onyxOrigin, originalOrigin, wasOnyxSite } from './action-links';
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

ed.hashes.sha512 = sha512;

export interface LinkKey {
  seedHex: string;
  pubKeyHex: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

export function generateLinkKey(): LinkKey {
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  const seedHex = bytesToHex(seed);
  seed.fill(0);
  return { seedHex, pubKeyHex: pubKeyFromSeed(seedHex) };
}

export function pubKeyFromSeed(seedHex: string): string {
  if (!HEX64.test(seedHex)) throw new Error('bad link secret');
  return bytesToHex(ed.getPublicKey(hexToBytes(seedHex)));
}

export interface LinkFragment {
  id: number;
  seedHex: string;
}

/** `<id>.<seedHex>` */
export function formatFragment(f: LinkFragment): string {
  if (!Number.isSafeInteger(f.id) || f.id <= 0) throw new Error('bad envelope id');
  if (!HEX64.test(f.seedHex)) throw new Error('bad link secret');
  return `${f.id}.${f.seedHex}`;
}

/**
 * Parses the fragment of a claim link (`#<id>.<seedHex>`, leading '#'
 * optional). Tolerates uppercase hex and stray whitespace from copy/paste,
 * and ignores what follows a complete secret (a trailing '.', '%20',
 * " (expires in 7 days)" pasted along with the link). A secret that is cut
 * short or runs on into more hex digits is refused.
 */
export function parseFragment(hash: string): LinkFragment | null {
  const raw = hash.trim().replace(/^#/, '');
  // Whitespace inside the link (a line break from a chat app) first; then the text as is,
  // so words after a space ("… expires") don't run into the secret.
  // The whitespace-free pass must be the whole link: otherwise a secret cut short
  // could borrow a hex-looking letter from the following words.
  const passes: Array<[string, RegExp]> = [
    [raw.replace(/\s+/g, ''), /^([1-9]\d{0,15})\.([0-9a-fA-F]{64})$/],
    [raw, /^([1-9]\d{0,15})\.([0-9a-fA-F]{64})(?![0-9a-fA-F])/],
  ];
  for (const [s, re] of passes) {
    const m = re.exec(s);
    if (!m || !m[1] || !m[2]) continue;
    const id = Number(m[1]);
    if (!Number.isSafeInteger(id)) return null;
    return { id, seedHex: m[2].toLowerCase() };
  }
  return null;
}

export function claimUrl(origin: string, f: LinkFragment, chainId: string): string {
  return `${origin}${actionPath(chainId, '/c')}#${formatFragment(f)}`;
}

// Never discard the network marker when a user pastes a full link. Old
// hosted URLs resolve through the same allowlist as a direct visit.
export function pastedClaimPath(text: string, origin: string, chainId: string): string | null {
  const raw = text.trim();
  const i = raw.indexOf('#');
  const fragment = parseFragment(i >= 0 ? raw.slice(i) : raw);
  if (!fragment) return null;
  const hash = '#' + formatFragment(fragment);
  const path = actionPath(chainId, '/c');
  if (i <= 0) return chainId === 'gnoland-1' ? null : path + hash;
  let source: URL;
  try { source = new URL(raw.slice(0, i)); } catch { return null; }
  const from = normalizePath(source.pathname);
  if (source.origin === origin && from === path) return path + hash;
  if (from !== '/c') return null;
  if (wasOnyxSite(origin, chainId) && (source.origin === origin || source.origin === onyxOrigin)) {
    return '/c' + hash; // the router will replace this with the fixed Onyx origin
  }
  if (origin === onyxOrigin && chainId === 'onyx-1' && source.origin === originalOrigin) return '/c' + hash;
  return null;
}

export interface ClaimParams {
  chainId: string;
  realmPath: string;
  id: number;
  pubKeyHex: string;
  to: string;
}

/** flick-claim:<chainId>:<realmPath>:<envelopeId>:<pubKeyHex>:<toBech32> */
export function claimMessage(p: ClaimParams): string {
  return `flick-claim:${p.chainId}:${p.realmPath}:${p.id}:${p.pubKeyHex}:${p.to}`;
}

export function signClaim(seedHex: string, message: string): string {
  if (!HEX64.test(seedHex)) throw new Error('bad link secret');
  return bytesToHex(ed.sign(new TextEncoder().encode(message), hexToBytes(seedHex)));
}

export function verifyClaim(pubKeyHex: string, message: string, sigHex: string): boolean {
  try {
    return ed.verify(hexToBytes(sigHex), new TextEncoder().encode(message), hexToBytes(pubKeyHex));
  } catch {
    return false;
  }
}
