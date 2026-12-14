import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { SettlementHistory } from "../src/chain/history.js";
import { FakeEvents } from "./fakes.js";

it("indexes successful settlements, keeps the cursor across restarts and isolates deployments", async () => {
  const db = new Database(":memory:");
  try {
    const events = new FakeEvents();
    const open = (chain = "dev", realm = "flick") => new SettlementHistory(db, events, async () => "dev", chain, realm, 60);
    const history = open();
    events.emit(64, "Claimed", 1);
    events.emit(91, "Cancelled", 2);
    events.emit(92, "Created", 3);
    await history.step();
    expect(history.get("1")).toBeNull();
    expect(history.get("2")).toEqual({ height: 91, fate: "cancelled" });
    expect(history.get("3")).toBeNull();
    events.emit(101, "Refunded", 3);
    events.down = true;
    await expect(history.step()).rejects.toThrow();
    events.down = false;
    await open().step();
    expect(history.get("1")).toEqual({ height: 64, fate: "claimed" });
    expect(history.get("3")).toEqual({ height: 101, fate: "refunded" });
    expect(open("dev", "other").get("2")).toBeNull();
    expect(open("another").get("2")).toBeNull();
    await expect(open("another").step()).rejects.toThrow();
  } finally { db.close(); }
});
