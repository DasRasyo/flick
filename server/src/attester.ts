import type Database from "better-sqlite3";
import { BusyError, PriorityQueue } from "./util/queue.js";
import { ApiError, busyError } from "./errors.js";
import type { TxResult, TxSender } from "./chain/types.js";
import type { Config } from "./config.js";
import { checkTurnstile } from "./http/turnstile.js";
import { isG1Address, isHandle } from "./util/validate.js";
import { formatGnot } from "./util/amount.js";
import type { Logger } from "./log.js";

export type LinkState = "ready" | "rapid_drop" | "low_balance" | "unavailable" | "not_configured";
export type LinkStatus = { address: string | null; state: LinkState; balance: number | null };
export type Binding = { handle: string; address: string; proof?: string };
export type BindReceipt = Pick<TxResult, "txHash" | "bindPayout">;
export interface Attester {
  status(): Promise<LinkStatus>;
  bind(input: Binding): Promise<BindReceipt>;
}

export const paused = () => new ApiError(503, "link_paused", "New receiving addresses are temporarily paused. Please try again later.");
type Settings = Pick<Config, "bindReserve" | "bindDropLimit" | "chainId" | "turnstile">;
const minute = 60_000;

// The signer owns the spending check. Never start two broadcasts against the
// same balance snapshot. Store the high-water history and pause across restarts.
export class LocalAttester implements Attester {
  private queue = new PriorityQueue(3);
  private sampling?: Promise<LinkStatus>;
  constructor(private db: Database.Database, private cfg: Settings, private tx: TxSender,
    private balanceOf: (address: string) => Promise<bigint>, private now = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS link_funds (
      id TEXT, time INTEGER, amount INTEGER, PRIMARY KEY(id, time)
    );
    CREATE TABLE IF NOT EXISTS link_pause (id TEXT PRIMARY KEY, until_ms INTEGER);`);
  }

  status(): Promise<LinkStatus> {
    return this.sampling ??= this.sample().catch((): LinkStatus => ({
      address: null, state: "unavailable", balance: null,
    })).finally(() => { this.sampling = undefined; });
  }

  private async sample(): Promise<LinkStatus> {
    const address = await this.tx.address("attester");
    if (!address) return { address, state: "unavailable", balance: null };
    const balance = Number(await this.balanceOf(address));
    if (!Number.isSafeInteger(balance) || balance < 0) throw paused();
    const now = this.now();
    const id = this.cfg.chainId + ":" + address;
    return this.db.transaction((): LinkStatus => {
      this.db.prepare("DELETE FROM link_funds WHERE time < ?").run(now - 10 * minute);
      this.db.prepare("INSERT INTO link_funds VALUES (?,?,?) ON CONFLICT(id,time) DO UPDATE SET amount=max(amount,excluded.amount)").run(id, now, balance);
      const peak = this.db.prepare("SELECT max(amount) FROM link_funds WHERE id=?").pluck().get(id) as number;
      let until = this.db.prepare("SELECT until_ms FROM link_pause WHERE id=?").pluck().get(id) as number | undefined;
      if (peak - balance >= this.cfg.bindDropLimit && (!until || now >= until)) {
        until = now + 15 * minute;
        this.db.prepare("INSERT OR REPLACE INTO link_pause VALUES (?,?)").run(id, until);
      }
      const state = balance < this.cfg.bindReserve ? "low_balance" : until && now < until ? "rapid_drop" : "ready";
      return { address, balance, state };
    })();
  }

  async bind(input: Binding) {
    if (!isHandle(input?.handle) || input.handle.startsWith("x:") || !isG1Address(input.address)) {
      throw new ApiError(400, "bad_request", "Invalid linking request.");
    }
    try {
      return await this.queue.run(0, () => this.process(input), {
        capped: true, signal: AbortSignal.timeout(12_000), abortError: busyError,
      });
    } catch (err) {
      if (err instanceof BusyError) throw busyError();
      throw err;
    }
  }

  private async process(input: Binding) {
    if (this.cfg.turnstile) await checkTurnstile(this.cfg.turnstile, input.proof);
    if ((await this.status()).state !== "ready") throw paused();
    try {
      const { txHash, bindPayout } = await this.tx.send("attester", "Bind", [input.handle, input.address]);
      return { txHash, bindPayout };
    } finally {
      // A periodic sample may have started while the tx was in flight.
      if (this.sampling) await this.sampling;
      await this.status();
    }
  }
}

// Operator DMs are plain text on both platforms. Never include a raw error,
// a user handle, an address or a verification code.
function operatorNotice(chain: string, now: number, title: string, detail: string, action: string, balance?: number | null): string {
  const utc = new Date(now).toISOString().slice(0, 19).replace("T", " ");
  const lines = [title, "Flick · " + chain + " · " + utc + " UTC", "", detail];
  if (balance !== undefined) {
    lines.push(balance === null ? "Attester balance unavailable." : "Attester balance · " + formatGnot(balance) + " GNOT");
  }
  return [...lines, "", action].join("\n");
}

function linkNotice(chain: string, now: number, result: LinkStatus, statusFailed: boolean): string {
  const { state, balance } = result;
  const pausedTitle = "⚠️ New account linking paused";
  switch (state) {
    case "ready":
      return operatorNotice(chain, now, "✅ New account linking resumed",
        "The signer is responding and the balance check passed. Users can link wallets again.",
        "No action needed.", balance);
    case "unavailable":
      return operatorNotice(chain, now, pausedTitle,
        statusFailed ? "The API couldn’t get a status response from the signer. Existing links remain in place."
          : "Flick couldn’t verify the attester wallet or its balance. Existing links remain in place.",
        statusFailed ? "Check the signer container and its connection to the API. Then check /api/health."
          : "Check the signer’s wallet setup and RPC connection. Then check /api/health.", balance);
    case "low_balance":
      return operatorNotice(chain, now, pausedTitle,
        "The attester balance is below the reserve for linking new accounts.",
        "Check the attester balance and reserve on this network. After replenishing the balance, check /api/health.", balance);
    case "rapid_drop":
      return operatorNotice(chain, now, pausedTitle,
        "A rapid balance drop within 10 minutes triggered a 15-minute pause.",
        "Review recent account links and attester spending. Check /api/health before resuming normal operation.", balance);
    case "not_configured":
      return operatorNotice(chain, now, pausedTitle,
        "Flick is missing a required setting for new wallet links.",
        "Check the signer socket, Turnstile, operator recipient and bot configuration.");
  }
}

// No customer identifiers in notifications. Retry undelivered warnings after
// adapter startup or transient failures, and suppress repeats across restarts.
export class LinkMonitor {
  state: LinkState = "unavailable";
  private running?: Promise<void>;
  constructor(private db: Database.Database, private service: Attester, private log: Logger,
    private alert: (message: string) => Promise<boolean>, private chain: string, private now = Date.now) {
    db.exec("CREATE TABLE IF NOT EXISTS link_alert (chain TEXT PRIMARY KEY, state TEXT, delivered INTEGER, attempted INTEGER)");
  }

  private nextTrafficNotice = 0;

  trafficNotice() {
    const now = this.now();
    if (now < this.nextTrafficNotice) return;
    this.nextTrafficNotice = now + 10 * minute;
    this.log.warn("extra account verification requested", { chain: this.chain });
    void this.alert(operatorNotice(this.chain, now, "ℹ️ Extra verification requested",
      "Several accounts tried to link from the same network or to the same wallet. Affected users need a private code.",
      "Monitor link activity if this continues. This check alone does not pause linking."))
      .then(sent => { if (!sent) this.log.warn("traffic alert delivery failed"); })
      .catch(() => this.log.warn("traffic alert delivery failed"));
  }

  poll() {
    return this.running ??= this.update().catch(() => {
      this.state = "unavailable";
      this.log.error("link monitor unavailable");
    }).finally(() => { this.running = undefined; });
  }

  private async update() {
    const response = await this.service.status().catch(() => null);
    const result: LinkStatus = response ?? { address: null, balance: null, state: "unavailable" };
    const { state, balance } = result;
    this.state = state;
    const last = this.db.prepare("SELECT * FROM link_alert WHERE chain=?").get(this.chain) as
      { state: LinkState; delivered: number; attempted: number } | undefined;
    const now = this.now();
    if (last?.state === state && (last.delivered || now - last.attempted < minute)) return;
    const initial = !last && state === "ready";
    this.db.prepare("INSERT OR REPLACE INTO link_alert VALUES (?,?,?,?)").run(this.chain, state, initial ? 1 : 0, now);
    if (initial) return;
    const details = { state, balance, chain: this.chain };
    if (state === "ready") this.log.info("new account linking resumed", details);
    else this.log.warn("new account linking paused", details);
    const message = linkNotice(this.chain, now, result, response === null);
    if (await this.alert(message).catch(() => false)) {
      this.db.prepare("UPDATE link_alert SET delivered=1 WHERE chain=? AND state=?").run(this.chain, state);
    } else this.log.warn("operator alert delivery failed, retrying");
  }
}
