import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { claimMessage, verifyEd25519 } from "../src/util/claim.js";
import { ADDR_BOB } from "./fakes.js";

function newLinkKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x as string;
  return { pubHex: Buffer.from(x, "base64url").toString("hex"), privateKey };
}

describe("claim message", () => {
  it("matches the realm format", () => {
    expect(claimMessage("dev", "gno.land/r/test/flick", 42, "ab".repeat(32), ADDR_BOB)).toBe(
      `flick-claim:dev:gno.land/r/test/flick:42:${"ab".repeat(32)}:${ADDR_BOB}`,
    );
  });

  it("verifies a signature made by the Go tools/devsign (seed 0x01 × 32)", () => {
    const pub = "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c";
    const sig =
      "61f8e3d4bc95a0b825592e98479210c707068f055caf2c63c64719764af7054cc9b2f3af9a721622b6839b0362ebc7b7d526d091af0dc09d9433687aeda75704";
    expect(verifyEd25519(pub, claimMessage("dev", "gno.land/r/test/flick", 2, pub, ADDR_BOB), sig)).toBe(true);
    expect(verifyEd25519(pub, claimMessage("dev", "gno.land/r/test/flick", 3, pub, ADDR_BOB), sig)).toBe(false);
  });

  it("binds every field of the message", () => {
    const k = newLinkKey();
    const msg = claimMessage("dev", "gno.land/r/test/flick", 7, k.pubHex, ADDR_BOB);
    const sig = sign(null, Buffer.from(msg), k.privateKey).toString("hex");
    expect(verifyEd25519(k.pubHex, msg, sig)).toBe(true);
    expect(verifyEd25519(k.pubHex, claimMessage("dev", "gno.land/r/test/flick", 8, k.pubHex, ADDR_BOB), sig)).toBe(false);
    expect(verifyEd25519(k.pubHex, claimMessage("gnoland-1", "gno.land/r/test/flick", 7, k.pubHex, ADDR_BOB), sig)).toBe(false);
    expect(verifyEd25519(k.pubHex, claimMessage("dev", "gno.land/r/other/flick", 7, k.pubHex, ADDR_BOB), sig)).toBe(false);
  });

  it("verifies RFC 8032 test vector 1 (empty message)", () => {
    const pub = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
    const sig =
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b";
    expect(verifyEd25519(pub, "", sig)).toBe(true);
    expect(verifyEd25519(pub, "x", sig)).toBe(false);
  });

  it("returns false for malformed input", () => {
    expect(verifyEd25519("zz", "m", "00".repeat(64))).toBe(false);
    expect(verifyEd25519("00".repeat(32), "m", "00")).toBe(false);
    expect(verifyEd25519("AB".repeat(32), "m", "00".repeat(64))).toBe(false);
  });
});
