// Telegram command logic, independent of grammY so it can be tested with
// plain objects. index.ts turns the returned TgReply into Bot API calls.
// Handles are `telegram:<numeric user id>`. All text is HTML: every
// user-controlled string goes through escapeHtml.
//
// Group etiquette: whatever can go to the user privately does (confirm
// links, errors, payment links); the group then only gets a reaction on the
// command, and a text only when the bot can't message the user.

import { AMOUNT_PREFIX, type BotCore, type ClaimOutcome, type ConfirmState, type PlatformUser, type CreateIntentResult, type RequestResult } from "../bot/core.js";
import { Raw, render, t, type MsgKey, type RenderParams } from "../bot/i18n.js";
import type { Fate, Intent } from "../bot/store.js";
import { claimText, gnot, shortAddress, statsText } from "../bot/text.js";
import { rejoinGroupedAmount } from "../util/amount.js";

export interface TgButton {
  text: string;
  url?: string;
  callbackData?: string;
}

export interface TgReply {
  html: string;
  buttons?: TgButton[];
  /**
   * In a group: react to the command with this emoji instead of posting
   * `html` (the user got a private message); `html` is the fallback when
   * reactions are not possible there.
   */
  react?: string;
  /** This is the sender's confirm message for that intent (replaced once sent or expired). */
  intentId?: string;
}

export const CLAIM_PREFIX = "claim:";
export const START_CONFIRM = "flick";
export const START_CLAIM = "claim";
export const START_LINK = "link";
export const START_REQUEST = "request";
export const START_HELP = "help";
/** "Check your private chat" reaction (in Telegram's allowed reaction list). */
export const ERROR_REACTION = "🤔";
export const DM_REACTION = "✍";

/**
 * Accounts that are not people: 777000 (Telegram service notifications /
 * linked-channel forwards), 136817688 (@Channel_Bot, posts "as a channel"),
 * 1087968824 (@GroupAnonymousBot, anonymous admins).
 */
export const NON_PERSON_IDS = new Set(["777000", "136817688", "1087968824"]);

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Template → HTML (literal text and parameters escaped; Raw parameters kept). */
function h(key: MsgKey, params: RenderParams = {}): string {
  return render(key, params, escapeHtml, escapeHtml);
}

const b = (s: string) => new Raw(`<b>${escapeHtml(s)}</b>`);

export function mention(id: string, name: string): string {
  return `<a href="tg://user?id=${encodeURIComponent(id)}">${escapeHtml(name)}</a>`;
}

export function deepLink(botUsername: string, payload: string): string {
  return `https://t.me/${botUsername}?start=${payload}`;
}

/** "/flick 5 note" or "/flick@MyBot 5 GNOT note" → amount + note. */
export function parseFlickCommand(text: string): { amount: string; note: string } | null {
  const m = /^\/flick(?:@\w+)?(?:\s+(\S+)(?:\s+(gnot)\b)?\s*([\s\S]*))?$/i.exec(text.trim());
  if (!m || !m[1]) return null;
  if (m[2]) return { amount: m[1] + " GNOT", note: (m[3] ?? "").trim() };
  return rejoinGroupedAmount(m[1], (m[3] ?? "").trim()); // "1 000 thanks" → ambiguous
}

/** "/request 5 note" → amount + note (amount "" when missing). */
export function parseRequestCommand(text: string): { amount: string; note: string } {
  const m = /^\/request(?:@\w+)?(?:\s+(\S+)(?:\s+(gnot)\b)?\s*([\s\S]*))?$/i.exec(text.trim());
  if (!m || !m[1]) return { amount: "", note: "" };
  if (m[2]) return { amount: m[1] + " GNOT", note: (m[3] ?? "").trim() };
  return rejoinGroupedAmount(m[1], (m[3] ?? "").trim()); // "2 500 rent" → ambiguous
}

export interface ReplyTarget extends PlatformUser {
  /** The message was posted on behalf of a chat (channel / anonymous admin). */
  senderChat?: boolean;
  /** Automatic forward from a linked channel. */
  automaticForward?: boolean;
}

export interface GroupFlickInput {
  chatId: string;
  chatType: "private" | "group" | "supergroup" | "channel";
  messageId: number;
  from: PlatformUser;
  /** The command itself was posted on behalf of a chat (anonymous admin / channel). */
  fromSenderChat?: boolean;
  text: string;
  /** Author of the message being replied to. */
  replyTo: ReplyTarget | null;
}

export interface Deps {
  botUsername: string;
  /** Sends a private message; false if the user has not started the bot. */
  dm(userId: string, reply: TgReply): Promise<boolean>;
}

function confirmReply(core: BotCore, intent: Intent): TgReply {
  const params = { amount: b(gnot(intent.amount)), name: b(intent.recipientName), note: intent.memo, timeLeft: core.confirmationTimeLeft(intent) };
  return {
    html: h(intent.memo ? "confirm.promptNote" : "confirm.prompt", params) + "\n" + h("confirm.adenaTelegram"),
    buttons: [{ text: t("confirm.button"), url: core.confirmUrl(intent.id) }],
    intentId: intent.id,
  };
}

/** What the sender's confirm message becomes once the send is done or the intent expired (no button). */
export function confirmClosed(intent: Intent, state: ConfirmState, web = ""): TgReply {
  if (state === "expired") return { html: h("confirm.expiredTelegram") };
  if (state === "mismatch") return { html: h("confirm.mismatch", { web }) };
  return { html: h("confirm.done", { amount: b(gnot(intent.chainAmount ?? intent.amount)), name: b(intent.recipientName) }) };
}

function commandReply(core: BotCore, r: CreateIntentResult | RequestResult): TgReply {
  if (!r.ok) {
    const reply: TgReply = { html: escapeHtml(r.error) };
    if (r.choices) reply.buttons = r.choices.map(({ label, data }) => ({ text: label, callbackData: data }));
    return reply;
  }
  if ("intent" in r) return confirmReply(core, r.intent);
  return {
    html: h("request.ready", { amount: b(gnot(r.amount)), address: shortAddress(r.address) }),
    buttons: [{ text: t("request.button"), url: r.url }],
  };
}

export async function handleAmountChoice(core: BotCore, from: PlatformUser, data: string): Promise<TgReply> {
  return commandReply(core, await core.chooseAmount("telegram", from.id, data));
}

// A user who hasn't opened a private chat yet can choose via a sender-bound /start link.
async function privateChoice(deps: Deps, userId: string, reply: TgReply): Promise<TgReply> {
  if (await deps.dm(userId, reply)) return { html: h("tg.dmNeutral"), react: DM_REACTION };
  return {
    html: reply.html,
    buttons: reply.buttons?.map(({ text, callbackData }) => ({ text, url: deepLink(deps.botUsername, callbackData!) })),
  };
}

function isNonPerson(u: ReplyTarget): boolean {
  return Boolean(u.isBot || u.senderChat || u.automaticForward || NON_PERSON_IDS.has(u.id));
}

/** Sends `reply` privately; in the group, a reaction (fallback text) or, if that failed, `reply` itself. */
async function privately(deps: Deps, userId: string, reply: TgReply, ack: MsgKey = "tg.dmNeutral"): Promise<TgReply> {
  if (await deps.dm(userId, reply)) return { html: h(ack), react: ERROR_REACTION };
  return { html: reply.html, ...(reply.buttons ? { buttons: reply.buttons } : {}) };
}

/**
 * Group: reply to someone's message with `/flick 5 [note]`. DMs the sender
 * the confirm link (and any error). Returns what to do in the group.
 */
export async function handleGroupFlick(core: BotCore, m: GroupFlickInput, deps: Deps): Promise<TgReply | null> {
  if (m.chatType === "private" || m.chatType === "channel") return { html: h("tg.useInGroup") };
  // An anonymous admin can't be messaged privately: answer in the group.
  if (m.fromSenderChat || NON_PERSON_IDS.has(m.from.id) || m.from.isBot) return { html: h("tg.badSender") };
  const p = parseFlickCommand(m.text);
  if (!p) return privately(deps, m.from.id, { html: h("tg.replyUsage") });
  if (!m.replyTo) {
    const command = deps.botUsername ? "/stats@" + deps.botUsername : "/stats";
    return privately(deps, m.from.id, { html: render("tg.replyNeeded", { command }, escapeHtml) });
  }
  if (isNonPerson(m.replyTo)) return privately(deps, m.from.id, { html: h("tg.badTarget") });
  const r = await core.createIntent({
    platform: "telegram",
    guildId: null,
    channelId: m.chatId,
    replyTo: String(m.messageId),
    sender: m.from,
    recipient: m.replyTo,
    amountText: p.amount,
    memo: p.note,
  });
  if (!r.ok && r.duplicate) return null;
  if (!r.ok && r.choices) return privateChoice(deps, m.from.id, commandReply(core, r));
  if (!r.ok) return privately(deps, m.from.id, { html: escapeHtml(r.error) });
  if (await deps.dm(m.from.id, confirmReply(core, r.intent))) {
    return { html: h("tg.dmSent"), react: DM_REACTION };
  }
  // The bot may not message someone who never started it: ask them to.
  return {
    html: h("tg.startChat", { mention: new Raw(mention(m.from.id, m.from.name)) }),
    buttons: [{ text: t("tg.openFlick"), url: deepLink(deps.botUsername, START_CONFIRM) }],
  };
}

function claimReply(o: ClaimOutcome): TgReply {
  const html = escapeHtml(claimText(o, "telegram"));
  if (o.kind === "bind") return { html, buttons: [{ text: t("button.link"), url: o.url }] };
  if (o.kind === "already_bound") return { html, buttons: [{ text: t("button.rebind"), url: o.rebindUrl }] };
  return { html };
}

/** `/start [payload]` in a private chat. */
export async function handleStart(core: BotCore, from: PlatformUser, payload: string, botUsername = ""): Promise<TgReply[]> {
  if (payload.startsWith(AMOUNT_PREFIX)) return [await handleAmountChoice(core, from, payload)];
  switch (payload) {
    case START_CONFIRM: {
      const open = core.openIntentsOf("telegram", from.id);
      if (open.length === 0) return [{ html: h("tg.nothingToConfirm") }];
      return open.map((i) => confirmReply(core, i));
    }
    case START_CLAIM:
      return [claimReply(await core.claimFor("telegram", from.id))];
    case START_LINK:
      return [claimReply(await core.linkFor("telegram", from.id))];
    case START_REQUEST:
      return [{ html: h("request.usage") }];
    case START_HELP:
    default:
      return [handleHelp(core, botUsername)];
  }
}

/** `/claim` (private chat; in groups we point to the private chat). */
export async function handleClaim(
  core: BotCore,
  from: PlatformUser,
  isPrivate: boolean,
  botUsername: string,
): Promise<TgReply> {
  if (!isPrivate) return privateOnly(botUsername, START_CLAIM);
  return claimReply(await core.claimFor("telegram", from.id));
}

/** `/link`: a bind link, or the change-address page when already set. */
export async function handleLink(
  core: BotCore,
  from: PlatformUser,
  isPrivate: boolean,
  botUsername: string,
): Promise<TgReply> {
  if (!isPrivate) return privateOnly(botUsername, START_LINK);
  return claimReply(await core.linkFor("telegram", from.id));
}

function privateOnly(botUsername: string, payload: string): TgReply {
  return {
    html: h("tg.privateOnly"),
    buttons: [{ text: t("tg.openFlick"), url: deepLink(botUsername, payload) }],
  };
}

function groupMessage(key: "welcome.telegram" | "help.group", botUsername: string, web: string): TgReply {
  const buttons: TgButton[] = [];
  if (botUsername) buttons.push({ text: t("welcome.guide"), url: deepLink(botUsername, START_HELP) });
  if (web.startsWith("https://")) buttons.push({ text: t("welcome.web"), url: web });
  return { html: t(key), ...(buttons.length ? { buttons } : {}) };
}

/** `/help`: the full guide in private, a quick example in groups. */
export function handleHelp(core: BotCore | null = null, botUsername = "", isPrivate = true): TgReply {
  if (!isPrivate) return groupMessage("help.group", botUsername, core?.webUrl ?? "");
  let html = t("help.telegram") + "\n\n" + h("help.waiting");
  if (core?.webUrl) html += "\n\n" + h("help.web", { web: core.webUrl }) + "\n" + h("help.cancel", { web: core.webUrl });
  if (botUsername) html += "\n\n" + render("help.telegramFallback", { bot: botUsername }, escapeHtml);
  const invite = core?.invites.telegram || (botUsername ? `https://t.me/${botUsername}?startgroup=flick` : "");
  if (invite) html += "\n\n" + h("help.inviteTelegram", { url: invite });
  return { html };
}

/**
 * Plain text (not a command) in the private chat: point to /help. Null for
 * groups, commands and empty text; the caller rate-limits the reply.
 */
export function handlePrivateText(text: string, chatType: string): TgReply | null {
  if (chatType !== "private") return null;
  const s = text.trim();
  if (!s || s.startsWith("/")) return null;
  return { html: h("tg.commandsOnly") };
}

/** The one intro when the bot is added to a group, or null for any other membership change. */
export function welcomeOnJoin(oldStatus: string, newStatus: string, chatType: string, botUsername = "", web = ""): TgReply | null {
  if (chatType !== "group" && chatType !== "supergroup") return null;
  const wasOut = oldStatus === "left" || oldStatus === "kicked";
  const isIn = newStatus === "member" || newStatus === "administrator";
  return wasOut && isIn ? groupMessage("welcome.telegram", botUsername, web) : null;
}

/** `/stats` */
export async function handleStats(core: BotCore): Promise<TgReply> {
  try {
    const { stats, url } = await core.stats();
    return { html: escapeHtml(statsText(stats, url)) };
  } catch {
    return { html: h("err.chainDown") };
  }
}

/**
 * `/request 5 note`: the payment link goes to the private chat. In a group,
 * the link is DMed (or the user is asked to start the bot); an error (never
 * sensitive) is answered where the command was written.
 */
export async function handleRequest(
  core: BotCore,
  from: PlatformUser,
  text: string,
  isPrivate: boolean,
  deps: Deps,
): Promise<TgReply> {
  const p = parseRequestCommand(text);
  const r = await core.requestLink("telegram", from.id, p.amount, p.note);
  const reply = commandReply(core, r);
  if (isPrivate) return reply;
  if (!r.ok) return r.choices ? privateChoice(deps, from.id, reply) : reply;
  if (await deps.dm(from.id, reply)) return { html: h("tg.requestDm"), react: DM_REACTION };
  return {
    html: h("tg.requestCantDm"),
    buttons: [{ text: t("tg.openFlick"), url: deepLink(deps.botUsername, START_REQUEST) }],
  };
}

export interface CallbackAnswer {
  text: string;
  showAlert: boolean;
  /** Opens the bot's private chat (t.me deep link) instead of only showing text. */
  url?: string;
}

/**
 * "Claim" button pressed. Checks the presser is the recipient (by from.id),
 * then delivers or DMs a bind link. Returns the callback-query answer
 * (plain text, at most 200 characters).
 */
export async function handleClaimCallback(
  core: BotCore,
  data: string,
  from: PlatformUser,
  deps: Deps,
): Promise<CallbackAnswer> {
  if (!data.startsWith(CLAIM_PREFIX)) return { text: t("unknownButton"), showAlert: false };
  const o = await core.claimButton("telegram", data.slice(CLAIM_PREFIX.length), from.id);
  switch (o.kind) {
    case "bind":
    case "already_bound": {
      const sent = await deps.dm(from.id, claimReply(o));
      if (sent) return { text: t("tg.dmBind"), showAlert: false };
      // One tap: Telegram opens the private chat; its Start sends the link (/start claim).
      return {
        text: t("tg.cantDm", { bot: deps.botUsername }).slice(0, 200),
        showAlert: false,
        url: deepLink(deps.botUsername, START_CLAIM),
      };
    }
    case "delivering": {
      const text = (o.amount === null ? t("claim.deliveringBatch") : t("claim.delivering", { amount: gnot(o.amount) }));
      if (!o.probation) return { text, showAlert: false };
      // The daily-limit explanation doesn't fit a callback popup: send the whole text privately.
      if (await deps.dm(from.id, claimReply(o))) return { text, showAlert: false };
      return { text: t("claim.probation").slice(0, 200), showAlert: true };
    }
    default:
      return { text: claimText(o, "telegram").slice(0, 200), showAlert: true };
  }
}

const FATE_KEY: Record<Exclude<Fate, "open">, MsgKey> = {
  claimed: "ann.claimed",
  cancelled: "ann.cancelled",
  refunded: "ann.refunded",
  gone: "ann.gone",
};

/** The public announcement in the group (see discord/handlers.ts buildAnnouncement). */
export function buildAnnouncement(intent: Intent, proofUrl = "", fate = intent.fate, botUsername = ""): TgReply {
  const amount = intent.chainAmount ?? intent.amount;
  const sender = new Raw(mention(intent.senderId, intent.senderName));
  const recipient = new Raw(mention(intent.recipientId, intent.recipientName));
  let html = h("ann.sent", { sender, amount: b(gnot(amount)), recipient });
  if (intent.memo) html += `\n“${escapeHtml(intent.memo)}”`;
  const proof = proofUrl ? `\n<a href="${escapeHtml(proofUrl)}">${h("ann.proof")}</a>` : "";
  if (intent.direct) return { html: html + "\n" + h("ann.direct") + proof };
  if (fate && fate !== "open") return { html: html + "\n" + h(FATE_KEY[fate]) + proof };
  // The public link opens this bot's private /start claim flow for whoever taps it.
  // The one-time address link is only issued in the private chat.
  const waiting = botUsername
    ? render("tg.waiting", {
        recipient: intent.recipientName, bot: botUsername, claimUrl: deepLink(botUsername, START_CLAIM),
      }, escapeHtml)
    : h("ann.waiting", { recipient: intent.recipientName });
  return {
    html: html + "\n" + waiting + proof,
    buttons: [{ text: t("button.claim"), callbackData: CLAIM_PREFIX + intent.id }],
  };
}
