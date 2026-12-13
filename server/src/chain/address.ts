// Realm (package) addresses, derived exactly like gno does:
// gnovm/pkg/gnolang DerivePkgCryptoAddr = first 20 bytes of
// sha256("pkgPath:" + path) (tm2 crypto.AddressFromPreimage), bech32 "g".
// Verified against the running chain: the realm's bank balance equals the
// sum of its open envelopes (amount + fee).

import { createHash } from "node:crypto";
import { bech32 } from "@scure/base";

export function realmAddress(pkgPath: string): string {
  if (!pkgPath) throw new Error("empty package path");
  const h = createHash("sha256").update("pkgPath:" + pkgPath, "utf8").digest().subarray(0, 20);
  return bech32.encode("g", bech32.toWords(h));
}
