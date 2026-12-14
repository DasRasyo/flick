// SQLite storage for bot intents and used bind-token nonces.
// Stores only what the confirm page and announcements need: platform ids,
// display names / usernames and the sender address the confirm page
// registered (needed for IntentStatus); never keys. Also tracks the fate
// of announced envelopes (to edit announcements once).

import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type IntentStatus = "pending" | "confirmed" | "expired" | "mismatch";
export type BotPlatform = "discord" | "telegram";
/** What happened to an announced waiting envelope. */
export type Fate = "open" | "claimed" | "cancelled" | "refunded" | "gone";
/** Final fates ("gone": the envelope is no longer open but the chain events did not say why). */
export const FINAL_FATES = ["claimed", "cancelled", "refunded", "gone"] as const;

export interface Intent {
  id: string;
  platform: BotPlatform;
  guildId: string | null;
  channelId: string | null; // Discord channel or Telegram chat
  replyTo: string | null; // message to reply to when announcing (Telegram)
  senderId: string;
  senderName: string;
  senderUsername: string | null; // real @username when the platform has one
  recipientId: string;
  recipientName: string;
  recipientUsername: string | null;
  /** Sender's g1 address, registered once by the confirm page (IntentStatus key). */
  senderAddress: string | null;
  amount: number; // ugnot requested
  memo: string;
  status: IntentStatus;
  createdAt: number; // unix seconds
  confirmedAt: number | null;
  chainAmount: number | null; // ugnot actually sent (from IntentStatus)
  envelopeId: number | null; // 0 = delivered directly
  direct: boolean | null;
  announcedAt: number | null;
  announceAttempts: number;
  /** Platform message id of the announcement (for later edits). */
  announceMsgId: string | null;
  envelopeExpires: number | null; // unix seconds
  fate: Fate | null; // null: not tracked (direct, or not announced)
  fateEdited: boolean;
  fateAttempts: number;
  nudgedAt: number | null;
  /**
   * Fate tracking: the last block height up to which no Claimed/Cancelled/
   * Refunded event for this envelope can exist (the envelope was still open
   * at that height). null = unknown (the fate is then reported neutrally).
   */
  fateScanned: number | null;
}

export type IntentCursor = Pick<Intent, "createdAt" | "id">;

export type NewIntent = Pick<
  Intent,
  "platform" | "guildId" | "channelId" | "replyTo" | "senderId" | "senderName" | "recipientId" | "recipientName" | "amount" | "memo"
> &
  Partial<Pick<Intent, "senderUsername" | "recipientUsername">>;

interface Row {
  id: string;
  platform: BotPlatform;
  guild_id: string | null;
  channel_id: string | null;
  reply_to: string | null;
  sender_id: string;
  sender_name: string;
  recipient_id: string;
  recipient_name: string;
  sender_address: string | null;
  amount: number;
  memo: string;
  status: IntentStatus;
  created_at: number;
  confirmed_at: number | null;
  chain_amount: number | null;
  envelope_id: number | null;
  direct: number | null;
  announced_at: number | null;
  announce_attempts: number;
  sender_username: string | null;
  recipient_username: string | null;
  announce_msg_id: string | null;
  envelope_expires: number | null;
  fate: Fate | null;
  fate_edited: number;
  fate_attempts: number;
  nudged_at: number | null;
  fate_scanned: number | null;
}

const toIntent = (r: Row): Intent => ({
  id: r.id,
  platform: r.platform,
  guildId: r.guild_id,
  channelId: r.channel_id,
  replyTo: r.reply_to,
  senderId: r.sender_id,
  senderName: r.sender_name,
  recipientId: r.recipient_id,
  recipientName: r.recipient_name,
  senderAddress: r.sender_address,
  amount: r.amount,
  memo: r.memo,
  status: r.status,
  createdAt: r.created_at,
  confirmedAt: r.confirmed_at,
  chainAmount: r.chain_amount,
  envelopeId: r.envelope_id,
  direct: r.direct === null ? null : r.direct === 1,
  announcedAt: r.announced_at,
  announceAttempts: r.announce_attempts,
  senderUsername: r.sender_username,
  recipientUsername: r.recipient_username,
  announceMsgId: r.announce_msg_id,
  envelopeExpires: r.envelope_expires,
  fate: r.fate,
  fateEdited: r.fate_edited === 1,
  fateAttempts: r.fate_attempts,
  nudgedAt: r.nudged_at,
  fateScanned: r.fate_scanned,
});

/** Columns added after the first release (added to existing databases). */
const ADDED_COLUMNS: Array<[string, string]> = [
  ["sender_username", "TEXT"],
  ["recipient_username", "TEXT"],
  ["announce_msg_id", "TEXT"],
  ["envelope_expires", "INTEGER"],
  ["fate", "TEXT"],
  ["fate_edited", "INTEGER NOT NULL DEFAULT 0"],
  ["fate_attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["nudged_at", "INTEGER"],
  ["fate_scanned", "INTEGER"],
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS intents (
  id TEXT PRIMARY KEY CHECK (length(id) = 32),
  platform TEXT NOT NULL CHECK (platform IN ('discord', 'telegram')),
  guild_id TEXT,
  channel_id TEXT,
  reply_to TEXT,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  sender_address TEXT,
  amount INTEGER NOT NULL CHECK (amount > 0),
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'expired', 'mismatch')),
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  chain_amount INTEGER,
  envelope_id INTEGER,
  direct INTEGER,
  announced_at INTEGER,
  announce_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS telegram_messages ON intents(channel_id, reply_to) WHERE platform='telegram';
CREATE INDEX IF NOT EXISTS intents_status_created ON intents (status, created_at);
CREATE TABLE IF NOT EXISTS used_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS used_nonces_expires ON used_nonces (expires_at);
`;

export class BotStore {
  readonly db: Database.Database;

  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new Database(file);
    // Refuse to run on a damaged file (it would fail request by request instead).
    const check = String(this.db.pragma("quick_check", { simple: true }));
    if (check !== "ok") {
      this.db.close();
      throw new Error(`SQLite integrity check failed for ${file}: ${check.slice(0, 200)} (restore a backup or move the file away)`);
    }
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
    const have = new Set((this.db.prepare(`PRAGMA table_info(intents)`).all() as { name: string }[]).map((c) => c.name));
    for (const [col, type] of ADDED_COLUMNS) {
      if (!have.has(col)) this.db.exec(`ALTER TABLE intents ADD COLUMN ${col} ${type}`);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS intents_fate ON intents (fate)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS health_probe (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)`);
  }

  /** True when the database accepts a write (false e.g. with the disk full or the file read-only). */
  writable(nowMs = Date.now()): boolean {
    try {
      this.db.prepare(`INSERT OR REPLACE INTO health_probe (id, at) VALUES (1, ?)`).run(nowMs);
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.db.close();
  }

  createIntent(input: NewIntent, nowSec: number): Intent {
    const id = randomBytes(16).toString("hex");
    this.db
      .prepare(
        `INSERT INTO intents (id, platform, guild_id, channel_id, reply_to, sender_id, sender_name,
           recipient_id, recipient_name, amount, memo, status, created_at, sender_username, recipient_username)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        id,
        input.platform,
        input.guildId,
        input.channelId,
        input.replyTo,
        input.senderId,
        input.senderName,
        input.recipientId,
        input.recipientName,
        input.amount,
        input.memo,
        nowSec,
        input.senderUsername ?? null,
        input.recipientUsername ?? null,
      );
    return this.getIntent(id)!;
  }

  /**
   * Sets the sender address once. Returns "set", "same" (already this
   * address), "conflict" (another address) or "missing".
   */
  setSenderAddress(id: string, address: string): "set" | "same" | "conflict" | "missing" {
    const r = this.db.prepare(`UPDATE intents SET sender_address = ? WHERE id = ? AND sender_address IS NULL`).run(address, id);
    if (r.changes === 1) return "set";
    const cur = this.getIntent(id);
    if (!cur) return "missing";
    return cur.senderAddress === address ? "same" : "conflict";
  }

  getIntent(id: string): Intent | null {
    const r = this.db.prepare(`SELECT * FROM intents WHERE id = ?`).get(id) as Row | undefined;
    return r ? toIntent(r) : null;
  }

  listPending(limit = 500, after?: IntentCursor): Intent[] {
    return (
      this.db
        .prepare(`SELECT * FROM intents WHERE status = 'pending' AND (created_at, id) > (?, ?)
                  ORDER BY created_at, id LIMIT ?`)
        .all(after?.createdAt ?? -1, after?.id ?? "", limit) as Row[]
    ).map(toIntent);
  }

  hasTelegramMessage(chat: string, message: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM intents WHERE platform='telegram' AND channel_id=? AND reply_to=?").get(chat, message);
  }

  /** Pending intents a sender created since `sinceSec`, newest first. */
  listPendingBySender(platform: BotPlatform, senderId: string, sinceSec: number, limit: number): Intent[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM intents WHERE platform = ? AND sender_id = ? AND status = 'pending' AND created_at > ?
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(platform, senderId, sinceSec, limit) as Row[]
    ).map(toIntent);
  }

  /** How many intents a sender created since `sinceSec` that are still pending. */
  countPendingBySender(platform: BotPlatform, senderId: string, sinceSec: number): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM intents WHERE platform = ? AND sender_id = ? AND status = 'pending' AND created_at > ?`)
      .get(platform, senderId, sinceSec) as { n: number };
    return r.n;
  }

  listUnannounced(maxAttempts: number, limit = 100, platforms: BotPlatform[] = ["discord", "telegram"]): Intent[] {
    if (!platforms.length) return [];
    return (
      this.db
        .prepare(
          `SELECT * FROM intents WHERE status = 'confirmed' AND announced_at IS NULL AND announce_attempts < ?
             AND platform IN (${platforms.map(() => "?").join(",")})
           ORDER BY confirmed_at LIMIT ?`,
        )
        .all(maxAttempts, ...platforms, limit) as Row[]
    ).map(toIntent);
  }

  /** Expired intents with a registered sender, still inside the grace period (late sends). */
  listGrace(nowSec: number, ttlSec: number, graceSec: number, limit = 500, after?: IntentCursor): Intent[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM intents WHERE status = 'expired' AND sender_address IS NOT NULL AND created_at >= ?
             AND (created_at, id) > (?, ?)
           ORDER BY created_at, id LIMIT ?`,
        )
        .all(nowSec - ttlSec - graceSec, after?.createdAt ?? -1, after?.id ?? "", limit) as Row[]
    ).map(toIntent);
  }

  markConfirmed(
    id: string,
    v: {
      chainAmount: number;
      envelopeId: number;
      direct: boolean;
      at: number;
      envelopeExpires?: number | null;
      /** Height at which the waiting envelope was seen open (fate scan start). */
      openAtHeight?: number | null;
    },
  ): boolean {
    const r = this.db
      .prepare(
        `UPDATE intents SET status = 'confirmed', confirmed_at = ?, chain_amount = ?, envelope_id = ?, direct = ?,
           envelope_expires = ?, fate_scanned = ?
         WHERE id = ? AND status IN ('pending', 'expired')`,
      )
      .run(v.at, v.chainAmount, v.envelopeId, v.direct ? 1 : 0, v.envelopeExpires ?? null, v.openAtHeight ?? null, id);
    return r.changes === 1;
  }

  /** Release an undelivered Discord confirmation unless a wallet has already picked it up. */
  expireUndeliveredMention(id: string): void {
    this.db.prepare(`UPDATE intents SET status = 'expired'
      WHERE id = ? AND platform = 'discord' AND status = 'pending' AND sender_address IS NULL`).run(id);
  }

  setStatus(id: string, status: IntentStatus, from: IntentStatus = "pending"): boolean {
    return this.db.prepare(`UPDATE intents SET status = ? WHERE id = ? AND status = ?`).run(status, id, from).changes === 1;
  }

  /** Records the announcement; waiting envelopes start being tracked (fate "open"). */
  markAnnounced(id: string, nowSec: number, msgId: string | null = null, track = false): void {
    this.db
      .prepare(
        `UPDATE intents SET announced_at = ?, announce_attempts = announce_attempts + 1, announce_msg_id = ?,
           fate = CASE WHEN ? THEN 'open' ELSE fate END
         WHERE id = ?`,
      )
      .run(nowSec, msgId, track ? 1 : 0, id);
  }

  /**
   * Announced waiting envelopes whose fate is not known yet, one page after
   * the intent id `afterId` (a rotating cursor: callers pass the last id of
   * the previous page and start again from "" when a page comes back short).
   */
  listOpenFates(limit = 200, afterId = ""): Intent[] {
    return (
      this.db.prepare(`SELECT * FROM intents WHERE fate = 'open' AND id > ? ORDER BY id LIMIT ?`).all(afterId, limit) as Row[]
    ).map(toIntent);
  }

  /** Raises the fate-scan height of an open envelope (never lowers it). */
  setFateScanned(id: string, height: number): void {
    this.db
      .prepare(`UPDATE intents SET fate_scanned = ? WHERE id = ? AND fate = 'open' AND (fate_scanned IS NULL OR fate_scanned < ?)`)
      .run(height, id, height);
  }

  /** Sets the final fate once (dedupe). Returns false if it was already set. */
  setFate(id: string, fate: Exclude<Fate, "open">): boolean {
    return this.db.prepare(`UPDATE intents SET fate = ? WHERE id = ? AND fate = 'open'`).run(fate, id).changes === 1;
  }

  /** Final fates whose announcement still needs (re)editing. */
  listFateEditsDue(maxAttempts: number, limit = 100, platforms: BotPlatform[] = ["discord", "telegram"]): Intent[] {
    if (!platforms.length) return [];
    return (
      this.db
        .prepare(
          `SELECT * FROM intents WHERE fate IN ('claimed', 'cancelled', 'refunded', 'gone') AND fate_edited = 0
             AND fate_attempts < ? AND announce_msg_id IS NOT NULL
             AND platform IN (${platforms.map(() => "?").join(",")})
           ORDER BY announced_at LIMIT ?`,
        )
        .all(maxAttempts, ...platforms, limit) as Row[]
    ).map(toIntent);
  }

  noteFateEdit(id: string, ok: boolean): void {
    this.db
      .prepare(`UPDATE intents SET fate_attempts = fate_attempts + 1, fate_edited = ? WHERE id = ?`)
      .run(ok ? 1 : 0, id);
  }

  /** Marks an expiry nudge as sent. Returns false if it was already sent. */
  markNudged(id: string, nowSec: number): boolean {
    return this.db.prepare(`UPDATE intents SET nudged_at = ? WHERE id = ? AND nudged_at IS NULL`).run(nowSec, id).changes === 1;
  }

  noteAnnounceFailure(id: string): void {
    this.db.prepare(`UPDATE intents SET announce_attempts = announce_attempts + 1 WHERE id = ?`).run(id);
  }

  /** Records a bind-token nonce as used. Returns false if it was already used. */
  consumeNonce(nonce: string, expiresAt: number): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO used_nonces (nonce, expires_at) VALUES (?, ?)`).run(nonce, expiresAt)
      .changes === 1;
  }

  /** Makes a nonce usable again (the bind was refused before broadcasting). */
  releaseNonce(nonce: string): void {
    this.db.prepare(`DELETE FROM used_nonces WHERE nonce = ?`).run(nonce);
  }

  /** Drops expired nonces and old intents. */
  purge(nowSec: number, intentRetentionSec: number): void {
    this.db.prepare(`DELETE FROM used_nonces WHERE expires_at < ?`).run(nowSec - 60);
    this.db.prepare(`DELETE FROM intents WHERE created_at < ?`).run(nowSec - intentRetentionSec);
    // Older databases retain this table. Keep expiring historical preferences.
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_locales'").get()) {
      this.db.prepare("DELETE FROM user_locales WHERE updated_at < ?").run(nowSec - 365 * 86400);
    }
  }
}
