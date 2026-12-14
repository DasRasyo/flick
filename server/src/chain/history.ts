import type Database from "better-sqlite3";
import { isEnvelopeId } from "../util/validate.js";
import type { ChainEvents, SettledFate } from "./events.js";

interface Entry { height: number; fate: SettledFate }

/** Single reader per deployment. A browser lookup never initiates a block scan. */
export class SettlementHistory {
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private readonly scope: string;

  constructor(private db: Database.Database, private events: ChainEvents, private network: () => Promise<string>,
    private chain: string, realm: string, private from = 0) {
    this.scope = JSON.stringify([chain, realm]);
    db.exec(`CREATE TABLE IF NOT EXISTS flick_results(
      scope TEXT, id TEXT, height INTEGER NOT NULL, fate TEXT NOT NULL, PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS flick_progress(scope TEXT PRIMARY KEY, low INTEGER NOT NULL, high INTEGER NOT NULL);`);
  }

  get(id: string): Entry | null {
    return this.db.prepare("SELECT height,fate FROM flick_results WHERE scope=? AND id=?").get(this.scope, id) as Entry | undefined ?? null;
  }

  /** Index a complete range or nothing. Never checkpoint past a failed read. */
  private async range(low: number, high: number) {
    const blocks = await this.events.heightsWithTxs(low, high);
    const rows: Array<Entry & { id: string }> = [];
    for (const height of blocks) {
      if (this.stopped) return;
      for (const { type, attrs } of await this.events.realmEvents(height)) {
        const id = attrs.id;
        if (!id || !isEnvelopeId(id)) continue;
        if (type === "Claimed" || type === "Cancelled" || type === "Refunded") {
          rows.push({ height, id, fate: type.toLowerCase() as SettledFate });
        }
      }
    }
    if (this.stopped) return;
    this.db.transaction(() => {
      const put = this.db.prepare("INSERT OR IGNORE INTO flick_results(scope,id,height,fate) VALUES(?,?,?,?)");
      for (const row of rows) put.run(this.scope, row.id, row.height, row.fate);
      this.db.prepare(`INSERT INTO flick_progress(scope,low,high) VALUES(?,?,?)
        ON CONFLICT(scope) DO UPDATE SET low=min(low,excluded.low),high=max(high,excluded.high)`).run(this.scope, low, high);
    })();
  }

  async step() {
    if (await this.network() !== this.chain) throw Error("history network mismatch");
    const tip = await this.events.latestHeight();
    if (this.stopped || tip < 1 || tip < this.from) return false;
    const prev = this.db.prepare("SELECT low,high FROM flick_progress WHERE scope=?").get(this.scope) as
      { low: number; high: number } | undefined;
    const start = prev ? prev.high + 1 : Math.max(1, this.from, tip - 19);
    if (start <= tip) await this.range(start, Math.min(start + 19, tip));
    if (prev && this.from && prev.low > this.from) {
      await this.range(Math.max(this.from, prev.low - 20), prev.low - 1);
      return true;
    }
    return tip >= start + 20;
  }

  start(onError: () => void) {
    let failed = false;
    const tick = async () => {
      let delay = 12000;
      try {
        if (await this.step()) delay = 3000;
        failed = false;
      } catch {
        if (!failed) onError();
        failed = true;
        delay = 30000;
      }
      if (!this.stopped) this.timer = setTimeout(tick, delay);
    };
    void tick();
    return () => { this.stopped = true; clearTimeout(this.timer); };
  }
}
