import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BotStore } from "../src/bot/store.js";

describe("BotStore migration", () => {
  it("adds the new columns to a database created by the first release", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flick-store-"));
    const file = path.join(dir, "old.sqlite");
    const old = new Database(file);
    old.exec(`CREATE TABLE intents (
      id TEXT PRIMARY KEY CHECK (length(id) = 32), platform TEXT NOT NULL, guild_id TEXT, channel_id TEXT, reply_to TEXT,
      sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, recipient_id TEXT NOT NULL, recipient_name TEXT NOT NULL,
      sender_address TEXT, amount INTEGER NOT NULL, memo TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL, confirmed_at INTEGER, chain_amount INTEGER, envelope_id INTEGER, direct INTEGER,
      announced_at INTEGER, announce_attempts INTEGER NOT NULL DEFAULT 0)`);
    old.prepare(`INSERT INTO intents (id, platform, sender_id, sender_name, recipient_id, recipient_name, amount, created_at)
      VALUES (?, 'discord', '1', 'A', '2', 'B', 5, 1)`).run("a".repeat(32));
    old.exec("ALTER TABLE intents ADD COLUMN locale TEXT NOT NULL DEFAULT 'en'");
    old.exec("UPDATE intents SET locale = 'tr'");
    old.exec("CREATE TABLE user_locales (platform TEXT, user_id TEXT, locale TEXT, updated_at INTEGER)");
    old.exec("INSERT INTO user_locales VALUES ('discord', '1', 'tr', 1)");
    old.close();
    const s = new BotStore(file);
    const intent = s.getIntent("a".repeat(32));
    expect(intent).toMatchObject({ fate: null, fateEdited: false, senderUsername: null });
    expect(intent).not.toHaveProperty("locale");
    s.purge(366 * 86400, 400 * 86400);
    expect(s.db.prepare("SELECT * FROM user_locales").all()).toEqual([]);
    s.close();
    new BotStore(file).close(); // idempotent
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("BotStore damaged or unwritable database", () => {
  it("refuses to start on a file that is not a database", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flick-store-"));
    const file = path.join(dir, "garbage.sqlite");
    fs.writeFileSync(file, Buffer.alloc(8192, 7));
    expect(() => new BotStore(file)).toThrow();
  });

  it("refuses to start on a database whose pages are damaged (quick_check)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flick-store-"));
    const file = path.join(dir, "damaged.sqlite");
    const s = new BotStore(file);
    for (let i = 0; i < 300; i++) s.consumeNonce(String(i), i);
    s.close();
    const buf = fs.readFileSync(file);
    expect(buf.length).toBeGreaterThan(8192);
    for (let i = 4096 + 100; i < buf.length; i += 37) buf[i] = (buf[i]! + 0x5a) & 0xff; // scramble everything after page 1
    fs.writeFileSync(file, buf);
    fs.rmSync(file + "-wal", { force: true });
    fs.rmSync(file + "-shm", { force: true });
    expect(() => new BotStore(file)).toThrow(/integrity|malformed|not a database/i);
  });

  it("writable() reports whether a write succeeds", () => {
    const s = new BotStore(":memory:");
    expect(s.writable()).toBe(true);
    s.close();
    expect(s.writable()).toBe(false);
  });
});
