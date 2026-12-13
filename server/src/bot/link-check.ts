import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type Database from "better-sqlite3";
import { ApiError } from "../errors.js";
import type { BindTokenPayload } from "../util/bindtoken.js";
import type { Config } from "../config.js";

type Challenge = { digest: Buffer; expires: number; tries: number; sent: boolean };
type DM = (handle: string, text: string) => Promise<boolean>;
const minute = 60_000;

// Distinct accounts, not page loads. Persist short-lived, keyed hashes only.
// The private confirmation code is deliberately memory-only.
export class LinkCheck {
  private codes = new Map<string, Challenge>();

  constructor(private db: Database.Database,
    private cfg: Pick<Config, "bindSecret" | "bindIpAccounts" | "bindWalletAccounts">,
    private now = Date.now, private onTraffic?: () => void) {
    db.exec(`CREATE TABLE IF NOT EXISTS link_activity (
      ip TEXT, wallet TEXT, account TEXT, seen INTEGER,
      PRIMARY KEY(ip, wallet, account)
    );
    CREATE INDEX IF NOT EXISTS link_activity_wallet ON link_activity(wallet);
    CREATE INDEX IF NOT EXISTS link_activity_seen ON link_activity(seen);
    CREATE TABLE IF NOT EXISTS link_code_delivery (account TEXT PRIMARY KEY, sent INTEGER);`);
    this.prune();
  }

  private hash(...parts: string[]) {
    return createHmac("sha256", this.cfg.bindSecret).update(JSON.stringify(["link-check-v1", ...parts])).digest();
  }

  prune() {
    const now = this.now();
    this.db.prepare("DELETE FROM link_activity WHERE seen <= ?").run(now - 10 * minute);
    this.db.prepare("DELETE FROM link_code_delivery WHERE sent <= ?").run(now - minute);
    for (const [key, c] of this.codes) if (c.expires <= now) this.codes.delete(key);
  }

  async confirm(payload: BindTokenPayload, ip: string, address: string, supplied: unknown, dm: DM) {
    this.prune();
    const now = this.now();
    const client = this.hash("ip", ip).toString("hex");
    const wallet = this.hash("wallet", address).toString("hex");
    const account = this.hash("account", payload.handle).toString("hex");
    const key = this.hash("challenge", payload.nonce, client, wallet, account).toString("hex");
    const code = this.codes.get(key);
    const needed = () => new ApiError(403, "link_code_required", "Enter the code sent by Flick in your private chat.");
    const expired = () => new ApiError(403, "link_code_expired", "That code has expired. Try again for a new code.");
    if (code) {
      if (!code.sent || supplied === undefined) throw needed();
      if (typeof supplied !== "string" || !/^\d{6}$/.test(supplied) ||
          !timingSafeEqual(this.hash(key, supplied), code.digest)) {
        if (--code.tries === 0) {
          this.codes.delete(key);
          throw expired();
        }
        throw new ApiError(403, "link_code_wrong", "Check the six digits in your private message and try again.");
      }
      this.codes.delete(key);
      return;
    }
    if (supplied !== undefined) throw expired();
    this.db.prepare("INSERT OR REPLACE INTO link_activity VALUES (?,?,?,?)").run(client, wallet, account, now);
    const count = (field: "ip" | "wallet", value: string) =>
      this.db.prepare("SELECT count(DISTINCT account) FROM link_activity WHERE " + field + " = ?").pluck().get(value) as number;
    if (count("ip", client) <= this.cfg.bindIpAccounts && count("wallet", wallet) <= this.cfg.bindWalletAccounts) return;

    if (!this.db.prepare("INSERT OR IGNORE INTO link_code_delivery VALUES (?,?)").run(account, now).changes) {
      throw new ApiError(429, "link_code_wait", "Wait a minute before requesting another code.");
    }
    this.onTraffic?.();
    const digits = randomInt(1_000_000).toString().padStart(6, "0");
    const c = { digest: this.hash(key, digits), expires: Math.min(payload.expiry * 1000, now + 3 * minute), tries: 5, sent: false };
    this.codes.set(key, c);
    c.sent = await dm(payload.handle, `Flick verification code: ${digits}\nReceiving address: ${address}\nExpires in 3 minutes or when the link expires. Only enter this code on Flick if you requested this address. Never share it.`).catch(() => false);
    if (!c.sent) {
      this.codes.delete(key);
      throw new ApiError(503, "link_code_unreachable", "Open the bot’s private chat or enable direct messages. Try again in a minute.");
    }
    throw needed();
  }
}
