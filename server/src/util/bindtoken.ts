// Bind tokens: proof that the platform told the bot "this person is
// <handle>". Format (URL-safe):
//
//   base64url("<handle>|<expiryUnixSec>|<nonceHex>") "." base64url(HMAC-SHA256)
//
// Tokens expire (default 10 minutes) and are single-use: the caller records
// the nonce when it is consumed (see BotStore.consumeNonce).

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isHandle } from "./validate.js";

export interface BindTokenPayload {
  handle: string;
  expiry: number; // unix seconds
  nonce: string; // 32 hex chars
}

export type VerifyResult =
  | { ok: true; payload: BindTokenPayload }
  | { ok: false; error: "malformed" | "bad_signature" | "expired" };

export class BindTokens {
  private readonly key: Buffer;

  constructor(
    secret: string,
    private readonly ttlSec = 600,
  ) {
    if (Buffer.byteLength(secret, "utf8") < 32) throw new Error("bind secret must be at least 32 bytes");
    this.key = Buffer.from(secret, "utf8");
  }

  private mac(data: string): Buffer {
    return createHmac("sha256", this.key).update("flick-bind-v1\n").update(data).digest();
  }

  issue(handle: string, nowSec = Math.floor(Date.now() / 1000)): { token: string; payload: BindTokenPayload } {
    if (!isHandle(handle)) throw new Error("bad handle");
    const payload: BindTokenPayload = {
      handle,
      expiry: nowSec + this.ttlSec,
      nonce: randomBytes(16).toString("hex"),
    };
    const data = `${payload.handle}|${payload.expiry}|${payload.nonce}`;
    const token = `${Buffer.from(data, "utf8").toString("base64url")}.${this.mac(data).toString("base64url")}`;
    return { token, payload };
  }

  verify(token: unknown, nowSec = Math.floor(Date.now() / 1000)): VerifyResult {
    if (typeof token !== "string" || token.length > 300) return { ok: false, error: "malformed" };
    const parts = token.split(".");
    if (parts.length !== 2) return { ok: false, error: "malformed" };
    const [p64, m64] = parts as [string, string];
    if (!/^[A-Za-z0-9_-]+$/.test(p64) || !/^[A-Za-z0-9_-]+$/.test(m64)) return { ok: false, error: "malformed" };
    const data = Buffer.from(p64, "base64url").toString("utf8");
    const mac = Buffer.from(m64, "base64url");
    const want = this.mac(data);
    if (mac.length !== want.length || !timingSafeEqual(mac, want)) return { ok: false, error: "bad_signature" };
    const f = data.split("|");
    if (f.length !== 3) return { ok: false, error: "malformed" };
    const [handle, exp, nonce] = f as [string, string, string];
    if (!isHandle(handle) || !/^\d{1,12}$/.test(exp) || !/^[0-9a-f]{32}$/.test(nonce)) {
      return { ok: false, error: "malformed" };
    }
    const expiry = Number(exp);
    if (nowSec >= expiry) return { ok: false, error: "expired" };
    return { ok: true, payload: { handle, expiry, nonce } };
  }
}
