// Link-claim message and ed25519 verification (node:crypto, no extra deps).

import { createPublicKey, verify, type KeyObject } from "node:crypto";

/** Exactly the realm's claimMessage (link.gno). */
export function claimMessage(
  chainId: string,
  realmPath: string,
  envelopeId: number | bigint | string,
  pubKeyHex: string,
  to: string,
): string {
  return `flick-claim:${chainId}:${realmPath}:${envelopeId.toString()}:${pubKeyHex}:${to}`;
}

// SPKI DER prefix for a raw 32-byte Ed25519 public key.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function ed25519PublicKey(pubKeyHex: string): KeyObject {
  const raw = Buffer.from(pubKeyHex, "hex");
  if (raw.length !== 32) throw new Error("ed25519 public key must be 32 bytes");
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

/** Returns false on any malformed input instead of throwing. */
export function verifyEd25519(pubKeyHex: string, message: string, sigHex: string): boolean {
  try {
    if (!/^[0-9a-f]{64}$/.test(pubKeyHex) || !/^[0-9a-f]{128}$/.test(sigHex)) return false;
    const key = ed25519PublicKey(pubKeyHex);
    return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(sigHex, "hex"));
  } catch {
    return false;
  }
}
