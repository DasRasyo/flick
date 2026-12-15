// Platform-agnostic bot logic: intents, confirmation polling, announcements
// (and their later edits), claim buttons, receiving-address (bind) links, the
// /api/link flow, deliveries and DMs. Platform adapters only translate
// between their SDK and these calls.

import { paused, type Attester, type BindReceipt } from "../attester.js";
import type { LinkCheck } from "./link-check.js";
import { randomBytes } from "node:crypto";
import { FateScan, type ChainEvents, type SettledFate } from "../chain/events.js";
import type { ChainReader, Envelope, Pending, RealmStats, TxSender } from "../chain/types.js";
import { GasPriceTooHighError, isUnfunded, TxError } from "../chain/types.js";
import { claimPendingStep, prepareClaimPending, sendPrepared, type PrepareResult, type StepResult } from "../delivery.js";
import { realmAddress } from "../chain/address.js";
import { ApiError, badRequest, busyError, unfundedError } from "../errors.js";
import type { Logger } from "../log.js";
import { errMsg, silentLogger } from "../log.js";
import { amountChoices, formatGnot, formatGnotInput, parseAmount, type AmountLimits, type AmountResult } from "../util/amount.js";
import type { BindTokens } from "../util/bindtoken.js";
import { BusyError } from "../util/queue.js";
import { RateLimiter } from "../util/ratelimit.js";
import { cleanMemo, cleanName, isG1Address, isHandle, isIntentId, makeHandle, MAX_MEMO_BYTES, memoProblem } from "../util/validate.js";
import { t, type MsgKey } from "./i18n.js";
import type { BotPlatform, Fate, Intent, IntentCursor, BotStore } from "./store.js";

export interface PlatformUser {
  id: string; // numeric platform user id
  name: string; // display name (shown on the confirm page)
  /** Real @username, when the platform has one. */
  username?: string | null;
  isBot?: boolean;
}

export interface CreateIntentInput {
  platform: BotPlatform;
  guildId: string | null;
  channelId: string | null;
  replyTo?: string | null;
  sender: PlatformUser;
  recipient: PlatformUser;
  amountText: string;
  memo?: string | null;
}

export const AMOUNT_PREFIX = "amount_";
export interface AmountOption { label: string; data: string }
type CommandError = { ok: false; error: string; duplicate?: boolean; choices?: AmountOption[] };
export type CreateIntentResult = { ok: true; intent: Intent; confirmUrl: string } | CommandError;

export interface Announcer {
  /** Posts the announcement. Returns the platform message id (for edits). Throws on failure. */
  announce(intent: Intent): Promise<string | null | void>;
  /** Edits an earlier announcement once the envelope's fate is known. */
  updateAnnouncement?(intent: Intent, fate: Exclude<Fate, "open">): Promise<void>;
  /** Private message with plain text. False when the user can't be reached. */
  dm?(userId: string, text: string): Promise<boolean>;
  /**
   * Replaces the sender's confirm message (the one with the "Confirm in
   * wallet" button, identified by the adapter's own `ref`) once the send is
   * done or the intent expired, removing the button. Throws on failure.
   */
  closeConfirm?(intent: Intent, ref: string, state: ConfirmState): Promise<void>;
}

/** What a sender's confirm message turns into. */
export type ConfirmState = "done" | "expired" | "mismatch";

export type ClaimOutcome =
  | { kind: "unknown" } // no such intent (too old or never existed)
  | { kind: "not_yours" }
  | { kind: "delivering"; amount: number | null; probation: boolean } // first ClaimPending checked and started
  | { kind: "capped" } // new receiving address: daily limit reached, delivered later by the keeper
  | { kind: "nothing_waiting"; address: string } // bound and nothing waits
  | { kind: "busy" } // a delivery for this handle was just started
  | { kind: "relay_busy" } // the relay's transaction queue is full
  | { kind: "fee_too_low" }
  | { kind: "unfunded" }
  | { kind: "bind"; url: string; pending: Pending; expiresInMin: number }
  | { kind: "already_bound"; address: string; rebindUrl: string }
  | { kind: "rate_limited" }
  | { kind: "error"; key: MsgKey };

export interface IntentView {
  id: string;
  platform: BotPlatform;
  recipientHandle: string;
  recipientName: string;
  recipientUsername?: string;
  senderName: string;
  senderUsername?: string;
  amount: number;
  memo: string;
  status: Intent["status"];
  recipientBound: boolean;
  recipientAddress?: string;
  expiresAt: number;
}

export type RequestResult =
  | { ok: true; url: string; amount: bigint; address: string }
  | (CommandError & { needsAddress?: boolean });

export interface BotCoreOptions {
  linkGuard?: { service: Attester; check: LinkCheck; turnstile: boolean; configured: boolean; refresh(): void };
  chainId: string;
  webUrl: string;
  intentTtlSec: number;
  bindTokenTtlSec: number;
  /** gnoweb base URL for proof links ("" = none). */
  gnowebUrl?: string;
  realmPath?: string;
  discordInviteUrl?: string;
  telegramBotUrl?: string;
  /** After the TTL, intents with a registered sender are still checked this long (late sends). */
  intentGraceSec?: number;
  maxAnnounceAttempts?: number;
  intentRetentionSec?: number;
  /** tm2 block/event reader for announcement fates (null: fates are reported neutrally). */
  events?: ChainEvents | null;
  /** Open fates checked per tracking pass (rotating through all of them). */
  fatePageSize?: number;
  /**
   * An intent whose envelope is already gone at the first check: how many
   * recent blocks are searched for the event that settled it (Claimed →
   * announced as delivered; anything else → not announced). Default 2000.
   */
  goneLookbackBlocks?: number;
  /** RPC calls per tracking pass for event scans. */
  fateScanBudget?: number;
  /**
   * POST /api/link waits this long (ms) for the background delivery of what
   * Bind did not pay, so the reply can say whether the rest is on its way or
   * held by the realm's daily cap (default 8000).
   */
  linkDeliveryWaitMs?: number;
  now?: () => number; // ms
}

/** A Bind the realm refused gives its token back at most this many times. */
export const BIND_PANIC_RETRIES = 3;
/** A realm refusal of Bind(handle, address) is remembered this long. */
const BIND_REJECT_TTL_MS = 5 * 60_000;
/** "Only an active attester…" (our key can't bind at all) is remembered this long, for every Bind. */
const ATTESTER_REJECT_TTL_MS = 60_000;

/** Unconfirmed sends one person may have open at a time (bounds polling work). */
export const MAX_OPEN_INTENTS_PER_SENDER = 5;

const NOT_FOUND = () => new ApiError(404, "not_found", "This request does not exist or is too old.");
const NUDGE_WINDOW_SEC = 24 * 3600;

/** English decimal amounts without grouping. */
export function gnot(ugnot: number | bigint): string {
  const s = formatGnot(ugnot);
  return `${s} GNOT`;
}

/** User-facing message for a failed amount parse (never echoes the input). */
export function amountError(r: Extract<AmountResult, { ok: false }>): string {
  switch (r.code) {
    case "missing":
      return t("amount.missing");
    case "too_long":
      return t("amount.tooLong");
    case "not_amount":
      return t("amount.notAmount");
    case "incomplete":
      return t("amount.incomplete");
    case "ambiguous":
      return t("amount.ambiguous");
    case "decimals":
      return t("amount.decimals");
    case "zero":
      return t("amount.zero");
    case "min":
      return t("amount.min", { amount: gnot(r.limit ?? 0n) });
    case "max":
      return t("amount.max", { amount: gnot(r.limit ?? 0n) });
  }
}

/** User-facing text for a realm panic during Bind (never the raw chain text). */
export function bindRejectionMessage(chainMessage: string): string {
  return BIND_REJECTIONS[bindRejectionReason(chainMessage)];
}

export type BindRejectionReason = "already_bound" | "attester" | "bad_address" | "bad_handle" | "other";

const BIND_REJECTIONS: Record<BindRejectionReason, string> = {
  already_bound: "This account already has a receiving address. Ask the bot with /link to change it.",
  attester: "Setting a receiving address isn’t available right now. Please try again later.",
  bad_address: "That address can't be used. Enter your own wallet address.",
  bad_handle: "This account can't use Flick.",
  other: "The chain refused the link. Ask the bot for a new one with /link.",
};

/** Machine-readable cause of a realm panic during Bind (`reason` in the 409 body). */
export function bindRejectionReason(chainMessage: string): BindRejectionReason {
  const m = chainMessage.toLowerCase();
  if (m.includes("already bound")) return "already_bound";
  if (m.includes("only an active attester")) return "attester";
  if (m.includes("invalid address") || m.includes("this realm")) return "bad_address";
  if (m.includes("bad handle")) return "bad_handle";
  return "other";
}

/** "g1abcd…wxyz" */
export function shortAddress(a: string): string {
  return a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

export class BotCore {
  private readonly announcers = new Map<BotPlatform, Announcer>();
  private readonly createLimit = new RateLimiter(10, 60_000);
  /** All attempts, valid or not (bounds chain queries from typo storms). */
  private readonly attemptLimit = new RateLimiter(30, 60_000);
  private readonly bindLinkLimit = new RateLimiter(10, 60_000);
  private readonly deliverLimit = new RateLimiter(1, 30_000);
  private polling = false;
  private maintaining = false;
  private lastGracePoll = 0;
  private readonly pollAfter: Partial<Record<"pending" | "expired", IntentCursor>> = {};
  private fateCursor = "";
  /** Intents whose envelope one pass already found gone without a settling event. */
  private readonly goneNoEvent = new Set<string>();
  // First poll after an envelope closed. Keep the unscanned range across
  // passes so busy blocks cannot turn a partial read into a mismatch.
  private readonly firstScans = new Map<number, { from: number; to: number }>();
  private timers: NodeJS.Timeout[] = [];
  private readonly now: () => number;
  /** Bind refusals by the realm: "<handle>:<address>" → error (see link). */
  private readonly bindRejected = new Map<string, { until: number; err: ApiError }>();
  /** Until when every Bind is refused without simulating (our attester is not active). */
  private attesterRejectedUntil = 0;
  /** Realm refusals per bind-token nonce (the token comes back at most BIND_PANIC_RETRIES times). */
  private readonly bindPanics = new Map<string, number>();
  /** A Telegram handoff can create multiple copies of the same confirmation. */
  private readonly confirmRefs = new Map<string, { refs: Set<string>; edits: Promise<void> }>();
  private confirmRefCount = 0;

  constructor(
    readonly store: BotStore,
    private readonly chain: ChainReader,
    private readonly tx: TxSender,
    private readonly tokens: BindTokens | null,
    private readonly opts: BotCoreOptions,
    private readonly log: Logger = silentLogger,
  ) {
    this.now = opts.now ?? Date.now;
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  registerAnnouncer(platform: BotPlatform, a: Announcer): () => void {
    this.announcers.set(platform, a);
    return () => {
      if (this.announcers.get(platform) === a) this.announcers.delete(platform);
    };
  }

  handleOf(platform: BotPlatform, userId: string): string {
    return makeHandle(platform, userId);
  }

  /** Base URL of the web app (links such as /mine). */
  get webUrl(): string {
    return this.opts.webUrl;
  }

  // Keep in sync with web/src/lib/action-links.ts. General navigation
  // (home, My Flicks) keeps using webUrl.
  private get actionBase(): string {
    return this.opts.chainId === "gnoland-1" ? this.webUrl + "/mainnet" : this.webUrl;
  }

  /** A delayed private-chat handoff must not restart the confirmation clock. */
  confirmationTimeLeft(intent: Intent): string {
    const seconds = Math.max(0, intent.createdAt + this.opts.intentTtlSec - this.nowSec());
    if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
    const minutes = Math.floor(seconds / 60);
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }

  get invites(): { discord: string; telegram: string } {
    return { discord: this.opts.discordInviteUrl ?? "", telegram: this.opts.telegramBotUrl ?? "" };
  }

  /** The intent id is in the fragment, so it never reaches hosting or CDN logs. */
  confirmUrl(intentId: string): string {
    return `${this.actionBase}/confirm#i=${intentId}`;
  }

  /** gnoweb page of the realm ("" when unknown). */
  realmUrl(): string {
    const g = this.opts.gnowebUrl;
    const p = this.opts.realmPath;
    if (!g || !p) return "";
    return `${g}/${p.replace(/^gno\.land\//, "")}`;
  }

  /** On-chain proof for an announcement: the envelope page, or the realm page (direct). */
  proofUrl(intent: Pick<Intent, "direct" | "envelopeId">): string {
    const base = this.realmUrl();
    if (!base) return "";
    if (!intent.direct && intent.envelopeId) return `${base}:e/${intent.envelopeId}`;
    return base;
  }

  // ------------------------------------------------------- confirm messages

  /** Keep at most 10,000 message references across all pending confirmations. */
  setConfirmRef(intentId: string, ref: string): void {
    if (this.confirmRefs.get(intentId)?.refs.has(ref)) return;
    if (this.confirmRefCount >= 10_000) {
      const oldest = this.confirmRefs.entries().next().value;
      if (oldest) {
        const [id, entry] = oldest;
        const first = entry.refs.values().next().value;
        if (first !== undefined && entry.refs.delete(first)) this.confirmRefCount--;
        if (!entry.refs.size) this.confirmRefs.delete(id);
      }
    }
    const entry = this.confirmRefs.get(intentId) ?? { refs: new Set<string>(), edits: Promise.resolve() };
    entry.refs.add(ref);
    this.confirmRefCount++;
    this.confirmRefs.set(intentId, entry);
  }

  /** Serialize edits for one intent so a slow expiry cannot overwrite a later delivery. */
  private closeConfirm(intent: Intent, state: ConfirmState): void {
    const entry = this.confirmRefs.get(intent.id);
    const a = this.announcers.get(intent.platform);
    if (!entry || !a?.closeConfirm) return;
    const refs = [...entry.refs];
    if (state !== "expired" || intent.senderAddress === null) {
      this.confirmRefCount -= refs.length;
      this.confirmRefs.delete(intent.id);
    }
    entry.edits = entry.edits.then(async () => {
      for (const ref of refs) {
        try {
          await a.closeConfirm?.(intent, ref, state);
        } catch (e) {
          this.log.debug("confirm message edit failed", { platform: intent.platform, err: errMsg(e) });
        }
      }
    });
  }

  // The callback contains only an opaque, single-use reference and an option index.
  // The command and exact amounts stay here until the owner picks an option.
  private readonly pendingAmounts = new Map<string, {
    owner: string;
    expires: number;
    values: string[];
    resume: (amount: string) => Promise<CreateIntentResult | RequestResult>;
  }>();

  private amountFailure(
    result: Extract<AmountResult, { ok: false }>, input: string, limits: AmountLimits,
    platform: BotPlatform, userId: string,
    resume: (amount: string) => Promise<CreateIntentResult | RequestResult>,
  ): CommandError {
    const pair = result.code === "ambiguous" ? amountChoices(input) : null;
    if (!pair) return { ok: false, error: amountError(result) };
    const id = randomBytes(16).toString("hex");
    const values: string[] = [];
    const choices: AmountOption[] = [];
    const lines = [t("amount.choose")];
    for (const value of pair) {
      if (value < limits.minAmount || value > limits.maxAmount) {
        lines.push(t("amount.unavailable", { amount: gnot(value), min: gnot(limits.minAmount), max: gnot(limits.maxAmount) }));
        continue;
      }
      choices.push({ label: gnot(value), data: AMOUNT_PREFIX + id + "_" + values.length });
      values.push(formatGnotInput(value));
    }
    if (!choices.length) return { ok: false, error: lines.slice(1).join("\n") };
    if (this.pendingAmounts.size >= 5000) this.pendingAmounts.delete(this.pendingAmounts.keys().next().value!);
    this.pendingAmounts.set(id, {
      owner: this.handleOf(platform, userId), expires: this.nowSec() + this.opts.intentTtlSec, values, resume,
    });
    return { ok: false, error: lines.join("\n"), choices };
  }

  async chooseAmount(platform: BotPlatform, userId: string, data: string): Promise<CreateIntentResult | RequestResult> {
    const [, id, index] = /^amount_([0-9a-f]{32})_([01])$/.exec(data) ?? [];
    const pending = id && this.pendingAmounts.get(id);
    if (!id || !pending || pending.owner !== this.handleOf(platform, userId) || pending.expires <= this.nowSec()) {
      return { ok: false, error: t("amount.stale") };
    }
    const amount = pending.values[Number(index)];
    if (!amount) return { ok: false, error: t("amount.stale") };
    this.pendingAmounts.delete(id);
    // Recheck limits, recipient, rate limits and current account state before creating anything.
    return pending.resume(amount);
  }

  // ---------------------------------------------------------------- intents

  async createIntent(input: CreateIntentInput): Promise<CreateIntentResult> {
    const fail = (key: MsgKey, params?: Record<string, string | number>) => ({ ok: false as const, error: t(key, params) });
    if (input.recipient.isBot) return fail("err.botRecipient");
    if (input.recipient.id === input.sender.id) return fail("err.self");
    try {
      makeHandle(input.platform, input.recipient.id);
    } catch {
      return fail("err.badRecipient");
    }
    if ((input.memo ?? "").length > 400) return fail("err.memoTooLong", { max: MAX_MEMO_BYTES });
    const memo = cleanMemo(input.memo);
    const problem = memoProblem(memo);
    if (problem === "too_long") return fail("err.memoTooLong", { max: MAX_MEMO_BYTES });
    if (problem === "bad_chars") return fail("err.memoChars");
    if (!this.attemptLimit.take(`${input.platform}:${input.sender.id}`)) return fail("err.tooMany");
    let cfg;
    try {
      cfg = await this.chain.config();
    } catch (e) {
      this.log.warn("config query failed", { err: errMsg(e) });
      return fail("err.chainDown");
    }
    if (cfg.paused) return fail("err.paused");
    const amt = parseAmount(input.amountText, cfg);
    if (!amt.ok) return this.amountFailure(amt, input.amountText, cfg, input.platform, input.sender.id,
      (amountText) => this.createIntent({ ...input, amountText }));
    // Replayed Telegram updates must not generate a second wallet confirmation.
    // This check and the insert below run synchronously after the last await.
    if (input.platform === "telegram" && input.channelId && input.replyTo && this.store.hasTelegramMessage(input.channelId, input.replyTo)) {
      return { ...fail("tg.duplicate"), duplicate: true };
    }
    // Only valid requests count against the limit, so typos don't lock anyone out.
    if (!this.createLimit.take(`${input.platform}:${input.sender.id}`)) return fail("err.tooMany");
    const open = this.store.countPendingBySender(input.platform, input.sender.id, this.nowSec() - this.opts.intentTtlSec);
    if (open >= MAX_OPEN_INTENTS_PER_SENDER) return fail("err.tooManyOpen", { max: MAX_OPEN_INTENTS_PER_SENDER });
    const intent = this.store.createIntent(
      {
        platform: input.platform,
        guildId: input.guildId,
        channelId: input.channelId,
        replyTo: input.replyTo ?? null,
        senderId: input.sender.id,
        senderName: cleanName(input.sender.name, 100),
        senderUsername: cleanName(input.sender.username ?? "", 64) || null,
        recipientId: input.recipient.id,
        recipientName: cleanName(input.recipient.name, 100),
        recipientUsername: cleanName(input.recipient.username ?? "", 64) || null,
        amount: Number(amt.ugnot),
        memo,
      },
      this.nowSec(),
    );
    return { ok: true, intent, confirmUrl: this.confirmUrl(intent.id) };
  }

  /** A sender's still-open intents (for Telegram's /start deep link). */
  openIntentsOf(platform: BotPlatform, senderId: string): Intent[] {
    return this.store.listPendingBySender(platform, senderId, this.nowSec() - this.opts.intentTtlSec, MAX_OPEN_INTENTS_PER_SENDER);
  }

  /** What GET /api/intent/:id returns. */
  async intentView(id: string): Promise<IntentView> {
    if (!isIntentId(id)) throw NOT_FOUND();
    let intent = this.store.getIntent(id);
    if (!intent) throw NOT_FOUND();
    if (intent.status === "pending") {
      try {
        await this.refreshIntent(intent);
        intent = this.store.getIntent(id)!;
      } catch (e) {
        this.log.debug("intent refresh failed", { err: errMsg(e) });
      }
    }
    const handle = this.handleOf(intent.platform, intent.recipientId);
    const addr = await this.chain.addressOf(handle);
    const view: IntentView = {
      id: intent.id,
      platform: intent.platform,
      recipientHandle: handle,
      recipientName: intent.recipientName,
      senderName: intent.senderName,
      amount: intent.amount,
      memo: intent.memo,
      status: intent.status,
      recipientBound: addr !== null,
      expiresAt: intent.createdAt + this.opts.intentTtlSec,
    };
    if (intent.recipientUsername) view.recipientUsername = intent.recipientUsername;
    if (intent.senderUsername) view.senderUsername = intent.senderUsername;
    if (addr) view.recipientAddress = addr;
    return view;
  }

  /** POST /api/intent/:id/sender: the confirm page registers the payer (set once, before the TTL). */
  async setSender(id: string, body: unknown): Promise<{ ok: true }> {
    if (!isIntentId(id)) throw NOT_FOUND();
    const address = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).address : undefined;
    if (!isG1Address(address)) throw badRequest("bad_address", "Enter a valid g1… address.");
    const intent = this.store.getIntent(id);
    if (!intent) throw NOT_FOUND();
    if (intent.status === "confirmed" || intent.status === "mismatch") {
      throw new ApiError(409, "not_pending", "This request is no longer open.");
    }
    if (intent.status === "expired" || this.nowSec() - intent.createdAt >= this.opts.intentTtlSec) {
      throw new ApiError(410, "intent_expired", "This request has expired. Ask the sender to use /flick again.");
    }
    const r = this.store.setSenderAddress(id, address);
    if (r === "missing") throw NOT_FOUND();
    if (r === "conflict") {
      throw new ApiError(409, "sender_set", "This request is already being paid from another address.");
    }
    return { ok: true };
  }

  /**
   * Checks one intent on chain (IntentStatus(sender, id)). Confirms it only
   * when handle and amount match and, for a waiting envelope, that envelope
   * still exists; otherwise marks it "mismatch" (never announced). Expires a
   * pending intent after the TTL; an expired intent with a registered sender
   * is still confirmed when the send shows up later (grace period, see
   * pollOnce).
   */
  async refreshIntent(intent: Intent): Promise<Intent["status"]> {
    const graceful = intent.status === "expired" && intent.senderAddress !== null;
    if (intent.status !== "pending" && !graceful) return intent.status;
    const onChain = intent.senderAddress ? await this.chain.intentStatus(intent.senderAddress, intent.id) : null;
    if (onChain) {
      const handle = this.handleOf(intent.platform, intent.recipientId);
      let problem: string | null = null;
      let env: Envelope | null = null;
      let openAt: number | null = null;
      let claimedAlready = false;
      // A malformed or unrelated RPC receipt is not evidence of a transfer.
      // Leave the intent eligible for the next poll.
      if (onChain.sender !== intent.senderAddress || !Number.isSafeInteger(onChain.envelope) ||
          onChain.envelope < 0 || onChain.direct !== (onChain.envelope === 0)) {
        this.log.warn("inconsistent intent receipt");
        return intent.status;
      }
      if (onChain.handle !== handle) problem = "handle";
      else if (onChain.amount !== intent.amount) problem = "amount";
      else if (onChain.envelope !== 0) {
        // Height first: the envelope is then known to be open at least up to it.
        openAt = await this.latestHeight();
        env = await this.chain.envelopeOf(onChain.envelope);
        if (env && (env.id !== onChain.envelope || env.sender !== onChain.sender || env.kind !== "handle" ||
            env.key !== handle || env.amount !== intent.amount)) {
          this.log.warn("waiting envelope does not match intent");
          return intent.status;
        }
        if (!env) {
          // Gone before the first check. Claimed (the recipient bound quickly)
          // is a real delivery and is announced as one; cancelled, refunded or
          // unknown is not announced.
          const fate = await this.goneEnvelopeFate(onChain.envelope, openAt);
          if (fate === null) return intent.status;
          if (fate === "claimed") claimedAlready = true;
          else problem = `envelope gone (${fate})`;
        }
      }
      if (problem) {
        if (!this.store.setStatus(intent.id, "mismatch", intent.status)) {
          return this.store.getIntent(intent.id)?.status ?? intent.status;
        }
        this.log.warn("intent not announced", { intent: intent.id, reason: problem });
        // The wallet sent something else than asked: tell the sender (a gone envelope is not that).
        if (problem === "handle" || problem === "amount") this.closeConfirm(intent, "mismatch");
        return "mismatch";
      }
      const changed = this.store.markConfirmed(intent.id, {
        chainAmount: onChain.amount,
        envelopeId: onChain.envelope,
        direct: onChain.direct || claimedAlready,
        at: onChain.at || this.nowSec(),
        envelopeExpires: env?.expires ?? null,
        openAtHeight: openAt,
      });
      if (!changed) return this.store.getIntent(intent.id)?.status ?? intent.status;
      if (graceful) this.log.info("late send confirmed after the intent expired", { intent: intent.id });
      return "confirmed";
    }
    if (intent.status === "pending" && this.nowSec() - intent.createdAt >= this.opts.intentTtlSec) {
      // The browser and the polling loop can check the same row concurrently.
      // Only the transition that actually committed may edit a chat message.
      if (!this.store.setStatus(intent.id, "expired")) {
        return this.store.getIntent(intent.id)?.status ?? intent.status;
      }
      this.closeConfirm(intent, "expired");
      return "expired";
    }
    return intent.status;
  }

  /** Search recent blocks first. Null means the lookup is still pending. */
  private async goneEnvelopeFate(envelopeId: number, openAt: number | null): Promise<SettledFate | "unknown" | null> {
    if (!this.opts.events) return "unknown";
    const lookback = this.opts.goneLookbackBlocks ?? 2000;
    let range = this.firstScans.get(envelopeId);
    if (!range) {
      // The claim may have been committed after openAt but before EnvelopeOf.
      const tip = await this.latestHeight();
      if (tip === null || tip < 1 || (openAt !== null && tip < openAt)) return null;
      range = { from: Math.max(0, tip - lookback), to: tip };
    }
    const budget = Math.max(21, this.opts.fateScanBudget ?? 300);
    const scan = new FateScan(this.opts.events, budget);
    while (range.to > range.from) {
      // One aligned window needs at most one metadata read and 20 blocks.
      if (scan.calls + 21 > budget) {
        if (this.firstScans.size >= 10_000) this.firstScans.delete(this.firstScans.keys().next().value!);
        this.firstScans.set(envelopeId, range);
        return null;
      }
      const from = Math.max(range.from, Math.floor((range.to - 1) / 20) * 20);
      const r = await scan.find(envelopeId, from, range.to);
      if (r.kind === "partial") return null;
      if (r.kind === "found" || r.kind === "unsupported") {
        this.firstScans.delete(envelopeId);
        return r.kind === "found" ? r.fate : "unknown";
      }
      range = { from: range.from, to: from };
    }
    this.firstScans.delete(envelopeId);
    return "unknown";
  }

  private async pollPage(queue: "pending" | "expired"): Promise<void> {
    const limit = 500;
    const read = (after?: IntentCursor) => queue === "pending"
      ? this.store.listPending(limit, after)
      : this.store.listGrace(this.nowSec(), this.opts.intentTtlSec, this.opts.intentGraceSec ?? 86_400, limit, after);
    const cursor = this.pollAfter[queue];
    let rows = read(cursor);
    if (cursor && !rows.length) rows = read();
    for (const intent of rows) {
      this.pollAfter[queue] = { createdAt: intent.createdAt, id: intent.id };
      try {
        await this.refreshIntent(intent);
      } catch (e) {
        this.log.debug("intent poll failed", { err: errMsg(e) });
        return;
      }
    }
    if (rows.length < limit) delete this.pollAfter[queue];
  }

  /** One polling pass: refresh pending intents (and, every minute, late ones), then announce. */
  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const t = this.now();
      await this.pollPage("pending");
      if (t - this.lastGracePoll >= 60_000) {
        this.lastGracePoll = t;
        await this.pollPage("expired");
      }
      await this.announceConfirmed();
    } finally {
      this.polling = false;
    }
  }

  async announceConfirmed(): Promise<void> {
    const max = this.opts.maxAnnounceAttempts ?? 3;
    for (const intent of this.store.listUnannounced(max, 100, [...this.announcers.keys()])) {
      const a = this.announcers.get(intent.platform);
      if (!a) continue; // that adapter is not running; keep it for later
      const amount = intent.chainAmount ?? intent.amount;
      const recipientHandle = this.handleOf(intent.platform, intent.recipientId);
      try {
        const msgId = await a.announce(intent);
        const waiting = !intent.direct && (intent.envelopeId ?? 0) > 0;
        this.store.markAnnounced(intent.id, this.nowSec(), msgId ? String(msgId) : null, waiting);
        if (intent.direct) void this.notifyReceived(recipientHandle, amount);
        this.closeConfirm(intent, "done");
      } catch (e) {
        this.store.noteAnnounceFailure(intent.id);
        this.log.warn("announce failed", { platform: intent.platform, err: errMsg(e) });
        if (intent.announceAttempts + 1 >= max) {
          // Given up: the send itself went through, so tell the people involved directly.
          this.closeConfirm(intent, "done");
          if (intent.direct) {
            void this.notifyReceived(recipientHandle, amount);
          } else {
            void this.dm(intent.platform, intent.senderId, t("ann.unposted", { amount: gnot(amount), name: intent.recipientName }));
          }
        }
      }
    }
  }

  /** Latest block height, or null when no event reader is configured or it fails. */
  private async latestHeight(): Promise<number | null> {
    if (!this.opts.events) return null;
    try {
      return await this.opts.events.latestHeight();
    } catch (e) {
      this.log.debug("height query failed", { err: errMsg(e) });
      return null;
    }
  }

  /**
   * Follows announced waiting envelopes: once one is gone, finds out from the
   * chain's events (block_results: Claimed / Cancelled / Refunded with
   * id=<envelope id>) what happened, records it once in SQLite and edits the
   * announcement. Also sends one expiry nudge per envelope (< 24 h left).
   *
   * Nothing is guessed: while an envelope is open, its scan height moves up
   * (no settling event can exist below it); once it is gone only the blocks
   * after that height are scanned, within a per-pass RPC budget. If the node
   * can't serve the blocks or no event is found, the fate is "gone" and the
   * announcement says neutrally that it is no longer waiting.
   *
   * Each pass checks one page of open fates and moves a rotating cursor, so
   * every open fate is eventually checked; one failing query skips that
   * envelope only (the pass stops after several failures in a row).
   */
  async trackAnnounced(): Promise<void> {
    if (this.maintaining) return;
    this.maintaining = true;
    try {
      const nowSec = this.nowSec();
      const pageSize = this.opts.fatePageSize ?? 200;
      let page = this.store.listOpenFates(pageSize, this.fateCursor);
      if (this.fateCursor && !page.length) page = this.store.listOpenFates(pageSize);
      this.fateCursor = "";
      // Height before the envelope queries: anything seen open is open at least up to it.
      const height = await this.latestHeight();
      const scan = this.opts.events ? new FateScan(this.opts.events, this.opts.fateScanBudget ?? 300) : null;
      let failures = 0;
      for (const intent of page) {
        // Resume after the last attempted row even on a short page.
        if (failures >= 5) break;
        this.fateCursor = intent.id;
        let env: Envelope | null;
        try {
          env = await this.chain.envelopeOf(intent.envelopeId ?? 0);
          failures = 0;
        } catch (e) {
          failures++;
          this.log.debug("fate check failed", { err: errMsg(e) });
          continue;
        }
        if (env) {
          if (height !== null) this.store.setFateScanned(intent.id, height);
          const left = env.expires - nowSec;
          if (left > 0 && left <= NUDGE_WINDOW_SEC && intent.nudgedAt === null &&
              this.announcers.get(intent.platform)?.dm && this.store.markNudged(intent.id, nowSec)) {
            const hours = Math.max(1, Math.round(left / 3600));
            const text = t(hours === 1 ? "dm.expiringOne" : "dm.expiring", { amount: gnot(env.amount), hours });
            await this.dm(intent.platform, intent.recipientId, text);
          }
          continue;
        }
        const fate = await this.settledFate(intent, scan, height);
        if (fate && this.store.setFate(intent.id, fate)) this.log.info("announced envelope settled", { intent: intent.id, fate });
      }
      if (page.length < pageSize && this.fateCursor === page.at(-1)?.id) this.fateCursor = "";
      const platforms = [...this.announcers].filter(([, a]) => a.updateAnnouncement).map(([platform]) => platform);
      for (const intent of this.store.listFateEditsDue(3, 100, platforms)) {
        const a = this.announcers.get(intent.platform);
        if (!a?.updateAnnouncement || !intent.fate || intent.fate === "open") continue;
        try {
          await a.updateAnnouncement(intent, intent.fate);
          this.store.noteFateEdit(intent.id, true);
        } catch (e) {
          this.store.noteFateEdit(intent.id, false);
          this.log.warn("announcement edit failed", { platform: intent.platform, err: errMsg(e) });
        }
      }
    } finally {
      this.maintaining = false;
    }
  }

  /** The fate of a gone envelope from chain events; null = not decided yet (scan continues next pass). */
  private async settledFate(intent: Intent, scan: FateScan | null, height: number | null): Promise<Exclude<Fate, "open"> | null> {
    const from = intent.fateScanned;
    if (!scan || from === null) return "gone";
    if (height === null || height < from) return null; // unknown or lagging height: try again
    try {
      const r = await scan.find(intent.envelopeId ?? 0, from, height);
      switch (r.kind) {
        case "found":
          this.goneNoEvent.delete(intent.id);
          return r.fate;
        case "partial":
          this.store.setFateScanned(intent.id, r.scannedTo);
          return null;
        case "unsupported":
          this.goneNoEvent.delete(intent.id);
          return "gone";
        case "none": {
          // The envelope query may have seen a block newer than `height`; the
          // next pass reads its height after that query, so one more look
          // covers it. Only then is the fate reported neutrally.
          this.store.setFateScanned(intent.id, r.to);
          if (this.goneNoEvent.delete(intent.id)) return "gone";
          if (this.goneNoEvent.size > 10_000) this.goneNoEvent.clear();
          this.goneNoEvent.add(intent.id);
          return null;
        }
      }
    } catch (e) {
      this.log.debug("fate event scan failed", { err: errMsg(e) });
      return null;
    }
  }

  start(pollMs: number, maintenanceMs = 60_000): void {
    const poll = setInterval(() => {
      void this.pollOnce().catch((e) => this.log.warn("poll failed", { err: errMsg(e) }));
    }, pollMs);
    const track = setInterval(() => {
      const now = this.nowSec();
      for (const [id, pending] of this.pendingAmounts) {
        if (pending.expires <= now) this.pendingAmounts.delete(id);
      }
      void this.trackAnnounced().catch((e) => this.log.warn("announcement tracking failed", { err: errMsg(e) }));
    }, maintenanceMs);
    const purge = setInterval(() => {
      try {
        this.store.purge(this.nowSec(), this.opts.intentRetentionSec ?? 35 * 86400);
      } catch (e) {
        this.log.warn("purge failed", { err: errMsg(e) });
      }
    }, 3_600_000);
    for (const x of [poll, track, purge]) {
      x.unref();
      this.timers.push(x);
    }
  }

  stop(): void {
    for (const x of this.timers) clearInterval(x);
    this.timers = [];
  }

  // ------------------------------------------------------------------- DMs

  async privateNotice(handle: string, message: string): Promise<boolean> {
    const [platform, id] = handle.split(":");
    if ((platform !== "telegram" && platform !== "discord") || !id) return false;
    return this.dm(platform, id, message);
  }

  private async dm(platform: BotPlatform, userId: string, text: string): Promise<boolean> {
    const a = this.announcers.get(platform);
    if (!a?.dm) return false;
    try {
      return await a.dm(userId, text);
    } catch (e) {
      this.log.debug("dm failed", { platform, err: errMsg(e) });
      return false;
    }
  }

  /**
   * "N GNOT arrived at g1…. Pass it on" DM after a Bind or delivery (when the
   * bot can reach them).
   */
  async notifyReceived(handle: string, ugnot: number, knownAddress?: string): Promise<boolean> {
    if (ugnot <= 0 || !isHandle(handle)) return false;
    const [platform, userId] = handle.split(":") as [string, string];
    if (platform !== "discord" && platform !== "telegram") return false;
    let address = knownAddress ?? null;
    if (!address) {
      // Delivered means bound: the lookup only fails when the chain is unreachable (then no DM).
      try {
        address = await this.chain.addressOf(handle);
      } catch (e) {
        this.log.debug("address lookup for the received DM failed", { err: errMsg(e) });
        return false;
      }
    }
    if (!address) return false;
    const key = platform === "telegram" ? "dm.receivedTelegram" : "dm.received";
    return this.dm(platform, userId, t(key, { amount: gnot(ugnot), address: shortAddress(address) }));
  }

  // ------------------------------------------------------------ claim/bind

  /** Bind link for a user (token in the URL fragment), or null if this server cannot issue tokens. */
  bindLink(platform: BotPlatform, userId: string): string | null {
    if (!this.tokens) return null;
    const { token } = this.tokens.issue(this.handleOf(platform, userId), this.nowSec());
    // `p` tells the web page which platform the copy should name.
    return `${this.actionBase}/link#t=${token}&p=${platform}`;
  }

  /** Page where the currently bound wallet can move the receiving address (Rebind). */
  rebindUrl(handle: string): string {
    return `${this.actionBase}/link#rebind=${encodeURIComponent(handle)}`;
  }

  /** Someone pressed "Claim" under an announcement. */
  async claimButton(platform: BotPlatform, intentId: string, presserId: string): Promise<ClaimOutcome> {
    const intent = isIntentId(intentId) ? this.store.getIntent(intentId) : null;
    if (!intent || intent.platform !== platform) return { kind: "unknown" };
    if (intent.recipientId !== presserId) return { kind: "not_yours" };
    return this.claimFor(platform, presserId);
  }

  /** /claim or a Claim button pressed by the recipient. */
  async claimFor(platform: BotPlatform, userId: string): Promise<ClaimOutcome> {
    let handle: string;
    try {
      handle = this.handleOf(platform, userId);
    } catch {
      return { kind: "error", key: "err.accountUnsupported" };
    }
    try {
      const [binding, pending] = await Promise.all([this.chain.bindingOf(handle), this.chain.pendingOf(handle)]);
      if (binding) {
        if (pending.count === 0) return { kind: "nothing_waiting", address: binding.address };
        if (!this.deliverLimit.take(handle)) return { kind: "busy" };
        const p = await prepareClaimPending({ chain: this.chain, tx: this.tx, log: this.log }, handle);
        switch (p.kind) {
          case "ready":
            void this.deliverInBackground(handle, p);
            return {
              kind: "delivering",
              amount: binding.probation ? p.amount : p.totalBefore,
              probation: binding.probation,
            };
          case "nothing":
            return { kind: "nothing_waiting", address: binding.address };
          case "gas_price_high":
            return { kind: "fee_too_low" };
          case "capped":
          case "fee_too_low":
          case "unfunded":
            return { kind: p.kind };
          case "busy":
            // prepareClaimPending only says "busy" when the relay queue is full.
            return { kind: "relay_busy" };
          case "failed":
            return { kind: "error", key: "err.generic" };
        }
      }
      return this.bindOutcome(platform, userId, handle, pending);
    } catch (e) {
      this.log.warn("claim lookup failed", { err: errMsg(e) });
      return { kind: "error", key: "err.chainDown" };
    }
  }

  /** /link: a bind link, or (already bound) the page to change the receiving address. */
  async linkFor(platform: BotPlatform, userId: string): Promise<ClaimOutcome> {
    let handle: string;
    try {
      handle = this.handleOf(platform, userId);
    } catch {
      return { kind: "error", key: "err.accountUnsupported" };
    }
    try {
      const binding = await this.chain.bindingOf(handle);
      if (binding) return { kind: "already_bound", address: binding.address, rebindUrl: this.rebindUrl(handle) };
      return this.bindOutcome(platform, userId, handle, await this.chain.pendingOf(handle));
    } catch (e) {
      this.log.warn("link lookup failed", { err: errMsg(e) });
      return { kind: "error", key: "err.chainDown" };
    }
  }

  private bindOutcome(platform: BotPlatform, userId: string, handle: string, pending: Pending): ClaimOutcome {
    if (!this.bindLinkLimit.take(handle)) return { kind: "rate_limited" };
    const url = this.bindLink(platform, userId);
    if (!url) return { kind: "error", key: "err.notConfigured" };
    return { kind: "bind", url, pending, expiresInMin: Math.round(this.opts.bindTokenTtlSec / 60) };
  }

  /**
   * Delivers everything waiting for a bound handle (ClaimPending, batches of
   * 5 with out-of-gas backoff and a fee check per call), then DMs the
   * recipient the total. Resolves to the delivered ugnot (callers may ignore it).
   */
  async deliverInBackground(
    handle: string,
    first?: Extract<PrepareResult, { kind: "ready" }>,
    alreadyDelivered = 0,
  ): Promise<number> {
    return (await this.deliverAll(handle, first, alreadyDelivered)).total;
  }

  /** deliverInBackground, also reporting why delivery stopped ("capped" = the realm's daily cap). */
  private async deliverAll(
    handle: string,
    first?: Extract<PrepareResult, { kind: "ready" }>,
    alreadyDelivered = 0,
    knownAddress?: string,
  ): Promise<{ total: number; count: number; stop: StepResult["kind"] | "error" }> {
    const d = { chain: this.chain, tx: this.tx, log: this.log, events: this.opts.events };
    let total = alreadyDelivered;
    let count = 0;
    let stop: StepResult["kind"] | "error" = "error";
    try {
      let step = first ? await sendPrepared(d, first) : await claimPendingStep(d, handle);
      for (let calls = 1; step.kind === "sent"; calls++) {
        total += step.amount;
        if (step.amount > 0) count += step.count;
        if (calls >= 40) break;
        step = await claimPendingStep(d, handle);
      }
      stop = step.kind;
      if (step.kind !== "sent" && step.kind !== "nothing") {
        this.log.info("delivery stopped; the keeper retries later", { reason: step.kind });
      }
    } catch (e) {
      this.log.warn("delivery failed", { err: errMsg(e) });
    }
    if (total > 0) await this.notifyReceived(handle, total, knownAddress);
    return { total, count, stop };
  }

  /** POST /api/link: bind the token's handle to `address` with the attester key. */
  async link(
    body: unknown,
    clientIp = "",
  ): Promise<{
    txHash: string;
    delivered: number;
    deliveredAmount: number;
    remaining: number | null;
    remainingCapped: boolean;
    alreadyLinked?: true;
  }> {
    if (!this.tokens) throw new ApiError(503, "not_configured", "Linking is not configured on this server.");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("bad_body", "Expected a JSON object.");
    const { token, address } = body as Record<string, unknown>;
    const v = this.tokens.verify(token, this.nowSec());
    if (!v.ok) {
      if (v.error === "expired") {
        throw new ApiError(410, "token_expired", "This link has expired. Ask the bot for a new one with /link.");
      }
      throw badRequest("bad_token", "This link is not valid. Ask the bot for a new one with /link.");
    }
    if (!isG1Address(address)) throw badRequest("bad_address", "Enter a valid g1… address.");
    const { handle, nonce, expiry } = v.payload;
    // Refused locally, before any simulation (the realm would refuse it too).
    if (this.opts.realmPath && address === realmAddress(this.opts.realmPath)) {
      throw new ApiError(409, "bind_rejected", BIND_REJECTIONS.bad_address, "bad_address");
    }
    // Checked before the refusal caches: a retry whose Bind landed is a success
    // even while a cached refusal (or the attester's) would otherwise answer.
    const bound = await this.chain.addressOf(handle);
    if (bound === address) {
      // Already receives at this very address: typically a retry after the
      // first request's answer was lost (server restart, network) although its
      // Bind landed. That is success, not "only that wallet can change it".
      const p = await this.chain.pendingOf(handle).catch(() => null);
      return { txHash: "", delivered: 0, deliveredAmount: 0, remaining: p?.count ?? null, remainingCapped: false, alreadyLinked: true };
    }
    const t0 = this.now();
    if (t0 < this.attesterRejectedUntil) {
      throw new ApiError(409, "bind_rejected", BIND_REJECTIONS.attester, "attester");
    }
    const rejectKey = `${handle}:${address}`;
    const rejected = this.bindRejected.get(rejectKey);
    if (rejected) {
      if (t0 < rejected.until) throw rejected.err;
      this.bindRejected.delete(rejectKey);
    }
    if (bound) {
      throw new ApiError(
        409,
        "already_bound",
        `This account already receives at ${bound}. Only that wallet can change it (Rebind).`,
      );
    }
    const guard = this.opts.linkGuard;
    const { proof, code } = body as Record<string, unknown>;
    if (guard) {
      if (!guard.configured || !clientIp) throw paused();
      if (guard.turnstile && proof === undefined) {
        throw new ApiError(403, "turnstile_required", "Complete verification to continue.");
      }
      if (guard.turnstile && (typeof proof !== "string" || !proof || proof.length > 2048)) {
        throw badRequest("turnstile_invalid", "Verification failed. Try again.");
      }
      await guard.check.confirm(v.payload, clientIp, address, code, (who, text) => this.privateNotice(who, text));
    }
    if (!this.store.consumeNonce(nonce, expiry)) {
      throw new ApiError(409, "token_used", "This link was already used. Ask the bot for a new one with /link.");
    }
    let receipt: BindReceipt;
    try {
      if (guard) {
        try {
          receipt = await guard.service.bind({ handle, address, proof: typeof proof === "string" ? proof : undefined });
        } finally {
          guard.refresh();
        }
      } else {
        receipt = await this.tx.send("attester", "Bind", [handle, address]);
      }
    } catch (e) {
      if ((e instanceof ApiError && e.code === "bind_rejected") || (e instanceof TxError && e.vmPanic && !isUnfunded(e.chainMessage))) {
        // Deterministic refusal: remember it, and give the token back only a
        // few times (else one token could make the attester simulate forever).
        const reason = e instanceof ApiError ? e.reason as BindRejectionReason : bindRejectionReason(e.chainMessage);
        const err = new ApiError(409, "bind_rejected", BIND_REJECTIONS[reason], reason);
        this.rememberBindRejection(rejectKey, err, reason);
        const n = (this.bindPanics.get(nonce) ?? 0) + 1;
        if (this.bindPanics.size >= 10_000) this.bindPanics.clear(); // nonces expire after the token TTL anyway
        this.bindPanics.set(nonce, n);
        if (n < BIND_PANIC_RETRIES) this.store.releaseNonce(nonce);
        throw err;
      }
      this.store.releaseNonce(nonce);
      if (e instanceof BusyError) throw busyError();
      if (e instanceof GasPriceTooHighError) {
        throw new ApiError(503, "gas_price_high", "Network fees are unusually high right now. Please try again later.");
      }
      if (e instanceof TxError) {
        if (isUnfunded(e.chainMessage)) throw unfundedError();
        if (e.vmPanic) {
          const reason = bindRejectionReason(e.chainMessage);
          throw new ApiError(409, "bind_rejected", BIND_REJECTIONS[reason], reason);
        }
        this.log.warn("Bind failed", { stage: e.stage, err: e.chainMessage });
        if (e.stage === "simulate") {
          throw new ApiError(503, "chain_unavailable", "The chain is not reachable right now. Please try again.");
        }
        throw new ApiError(502, "broadcast_failed", "Could not submit the link right now. Please try again.");
      }
      throw e;
    }
    // A smaller queue can also mean cancellation or refund.
    let delivered = receipt.bindPayout?.count ?? 0;
    let deliveredAmount = receipt.bindPayout?.amount ?? 0;
    // A failed read says nothing about the queue after Bind.
    let after = await this.chain.pendingOf(handle).catch(() => null);
    let remainingCapped = false;
    if (!after || after.count > 0) {
      // Bind pays at most 5: deliver the rest now (ClaimPending) and wait a
      // little for it, so the page can tell "on its way" from "held by the
      // realm's daily cap for new receiving addresses". If it takes longer,
      // it keeps going in the background (the keeper retries too).
      const run = this.deliverAll(handle, undefined, deliveredAmount, address);
      let timer: NodeJS.Timeout | undefined;
      const waited = await Promise.race([
        run,
        new Promise<null>((r) => {
          timer = setTimeout(() => r(null), this.opts.linkDeliveryWaitMs ?? 8_000);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (waited) {
        delivered += waited.count;
        deliveredAmount = waited.total;
        after = await this.chain.pendingOf(handle).catch(() => null);
        remainingCapped = (after?.count ?? 0) > 0 && waited.stop === "capped";
      }
    } else if (deliveredAmount > 0) {
      void this.notifyReceived(handle, deliveredAmount, address);
    }
    return {
      txHash: receipt.txHash,
      delivered,
      deliveredAmount,
      remaining: after?.count ?? null,
      remainingCapped,
    };
  }

  private rememberBindRejection(key: string, err: ApiError, reason: BindRejectionReason): void {
    const t = this.now();
    if (reason === "attester") {
      this.attesterRejectedUntil = t + ATTESTER_REJECT_TTL_MS;
      return;
    }
    if (this.bindRejected.size >= 5_000) {
      for (const [k, v] of this.bindRejected) if (t >= v.until) this.bindRejected.delete(k);
      if (this.bindRejected.size >= 5_000) this.bindRejected.delete(this.bindRejected.keys().next().value!);
    }
    this.bindRejected.set(key, { until: t + BIND_REJECT_TTL_MS, err });
  }

  // ------------------------------------------------------- stats / request

  async stats(): Promise<{ stats: RealmStats; url: string }> {
    return { stats: await this.chain.stats(), url: this.realmUrl() };
  }

  /** /request <amount> [note]: a /pay link to the user's receiving address. */
  async requestLink(platform: BotPlatform, userId: string, amountText: string, note: string): Promise<RequestResult> {
    let handle: string;
    try {
      handle = this.handleOf(platform, userId);
    } catch {
      return { ok: false, error: t("err.accountUnsupported") };
    }
    if (!amountText.trim()) return { ok: false, error: t("request.usage") };
    // Loose cap on attempts (each one queries the chain); the real limit is taken once the input is valid.
    if (!this.attemptLimit.take(`${platform}:${userId}`)) return { ok: false, error: t("err.tooMany") };
    if (note.length > 400) return { ok: false, error: t("err.memoTooLong", { max: MAX_MEMO_BYTES }) };
    const memo = cleanMemo(note);
    const problem = memoProblem(memo);
    if (problem === "too_long") return { ok: false, error: t("err.memoTooLong", { max: MAX_MEMO_BYTES }) };
    if (problem === "bad_chars") return { ok: false, error: t("err.memoChars") };
    let address: string | null;
    let minAmount: number;
    try {
      address = await this.chain.addressOf(handle);
      minAmount = (await this.chain.config()).minAmount;
    } catch (e) {
      this.log.warn("request lookup failed", { err: errMsg(e) });
      return { ok: false, error: t("err.chainDown") };
    }
    if (!address) return { ok: false, error: t("request.noAddress"), needsAddress: true };
    const limits = { minAmount, maxAmount: 10n ** 15n };
    const amt = parseAmount(amountText, limits);
    if (!amt.ok) return this.amountFailure(amt, amountText, limits, platform, userId,
      (selected) => this.requestLink(platform, userId, selected, memo));
    if (!this.createLimit.take(`${platform}:${userId}`)) return { ok: false, error: t("err.tooMany") };
    const q = new URLSearchParams();
    q.set("to", address);
    q.set("amount", formatGnotInput(amt.ugnot)); // like the web: "1.1250", never "1.125"
    q.set("ref", randomBytes(9).toString("base64url")); // 12 chars of [A-Za-z0-9_-]
    if (memo) q.set("note", memo);
    return { ok: true, url: `${this.actionBase}/pay?${q.toString()}`, amount: amt.ugnot, address };
  }
}
