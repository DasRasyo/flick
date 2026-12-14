// Discord command logic, independent of discord.js so it can be tested with
// plain objects. index.ts converts the returned Reply into discord.js calls.
//
// Markup safety: every user-controlled string (display names, notes) goes
// through escapeDiscord; error texts never echo user input; pings are limited
// by allowedMentions (Reply.mentionUsers).

import type { AmountOption, BotCore, ClaimOutcome, ConfirmState, CreateIntentResult, PlatformUser, RequestResult } from "../bot/core.js";
import { Raw, render, t, type MsgKey, type RenderParams } from "../bot/i18n.js";
import type { Fate, Intent } from "../bot/store.js";
import { claimText, gnot, shortAddress, statsText } from "../bot/text.js";
import { rejoinGroupedAmount } from "../util/amount.js";

interface LinkButton {
  label: string;
  url: string;
  emoji?: string;
}

export interface Reply {
  content: string;
  ephemeral: boolean;
  /** URL buttons. */
  link?: LinkButton;
  links?: LinkButton[];
  /** An interaction button (custom id). */
  button?: { label: string; customId: string };
  choices?: AmountOption[];
  /** User ids that may be pinged; everything else is suppressed. */
  mentionUsers?: string[];
  /** This is the sender's confirm message for that intent (replaced once sent or expired). */
  intentId?: string;
}

export const HELP_BUTTON = "flick-help";
export const CLAIM_PREFIX = "flick-claim:";

const eph = (content: string, extra: Partial<Reply> = {}): Reply => ({ content, ephemeral: true, mentionUsers: [], ...extra });

/** Escapes Discord markdown (and breaks mentions) so user text is shown literally. */
export function escapeDiscord(s: string): string {
  // Break URLs first: once ":" is escaped the scheme no longer matches.
  return s
    .replace(/https?:\/\//gi, (m) => m.replace("//", "/​/"))
    .replace(/([\\*_`~|>#\-[\]()<:])/g, "\\$1")
    .replace(/@/g, "@​");
}

/** Template with escaped parameters (trusted template markdown is kept). */
function md(key: MsgKey, params: RenderParams = {}): string {
  return render(key, params, escapeDiscord);
}

const bold = (s: string) => new Raw(`**${s}**`);

export interface FlickArgs {
  user: PlatformUser;
  guildId: string | null;
  channelId: string | null;
  target: PlatformUser | null;
  amount: string;
  note?: string | null;
  /** The bot can post the announcement in this channel (default true). */
  canPost?: boolean;
}

// Discord marks ephemeral replies "Only you can see this" itself.
function confirmContent(core: BotCore, intent: Intent): string {
  const params = {
    amount: bold(gnot(intent.amount)),
    name: bold(escapeDiscord(intent.recipientName)),
    note: intent.memo,
    timeLeft: core.confirmationTimeLeft(intent),
  };
  return md(intent.memo ? "confirm.promptNote" : "confirm.prompt", params) + "\n" + t("confirm.adenaDiscord");
}

/** What the sender's confirm message becomes once the send is done or the intent expired (no button). */
export function confirmClosed(intent: Intent, state: ConfirmState, web = ""): Reply {
  const content =
    state === "done"
      ? md("confirm.done", { amount: bold(gnot(intent.chainAmount ?? intent.amount)), name: bold(escapeDiscord(intent.recipientName)) })
      : state === "mismatch"
        ? t("confirm.mismatch", { web })
        : t("confirm.expired");
  return { content, ephemeral: true, mentionUsers: [] };
}

/** One intro message when the bot joins a server. */
export function buildWelcome(web = ""): Reply {
  const reply: Reply = { content: t("welcome.discord"), ephemeral: false, mentionUsers: [] };
  reply.button = { label: t("welcome.guide"), customId: HELP_BUTTON };
  if (web.startsWith("https://")) reply.link = { label: t("welcome.web"), url: web };
  return reply;
}

/** `/flick user amount [note]` → ephemeral reply with the confirm link. */
export async function handleFlick(core: BotCore, a: FlickArgs): Promise<Reply> {
  if (!a.guildId) return eph(t("dc.useInServer"));
  if (!a.target) return eph(t("dc.pickUser"));
  // Without a way to announce it, the recipient would never see the Flick.
  if (a.canPost === false) return eph(t("dc.cantPost"));
  const r = await core.createIntent({
    platform: "discord",
    guildId: a.guildId,
    channelId: a.channelId,
    sender: a.user,
    recipient: a.target,
    amountText: a.amount,
    memo: a.note ?? "",
  });
  return commandReply(core, r);
}

function commandReply(core: BotCore, r: CreateIntentResult | RequestResult): Reply {
  if (!r.ok) return eph(r.error, r.choices ? { choices: r.choices } : {});
  if ("url" in r) {
    return eph(`${md("request.ready", { amount: bold(gnot(r.amount)), address: shortAddress(r.address) })}\n${r.url}`, {
      link: { label: t("request.button"), url: r.url },
    });
  }
  return eph(confirmContent(core, r.intent), {
    link: { label: t("confirm.button"), url: r.confirmUrl },
    intentId: r.intent.id,
  });
}

export interface MentionMessage {
  author: PlatformUser;
  guildId: string | null;
  channelId: string;
  content: string;
  botId: string;
  /** Users mentioned in the message, by id. */
  mentions: Map<string, PlatformUser>;
}

export interface ParsedMention {
  recipientId: string;
  amount: string;
  note: string;
}

/** Parses "<@bot> <@user> 5 [GNOT] note…". Returns null if it is not a send. */
export function parseMention(content: string, botId: string): ParsedMention | null {
  const prefix = /^<@!?(\d+)>/.exec(content.trimStart());
  if (!prefix || prefix[1] !== botId) return null;
  const rest = content.trimStart().slice(prefix[0].length).trim();
  const m = /^<@!?(\d{1,32})>\s+(\S+)(?:\s+(gnot)\b)?\s*([\s\S]*)$/i.exec(rest);
  if (!m || m[1] === botId) return null;
  if (m[3]) return { recipientId: m[1]!, amount: m[2]! + " GNOT", note: (m[4] ?? "").trim() };
  return { recipientId: m[1]!, ...rejoinGroupedAmount(m[2]!, (m[4] ?? "").trim()) }; // "1 000 thanks" → ambiguous
}

export interface MentionResult {
  /** Reply to post in the channel (when the DM failed or input was wrong), if any. */
  channelReply: Reply | null;
  dmSent: boolean;
}

/**
 * `@Flick @user 5 note` in a guild channel → DM the sender the confirm link.
 * `dm` returns false when the user's DMs are closed.
 */
export async function handleMention(
  core: BotCore,
  msg: MentionMessage,
  dm: (userId: string, reply: Reply) => Promise<boolean>,
): Promise<MentionResult> {
  if (!msg.guildId) return { channelReply: null, dmSent: false };
  // Usage and errors go to the sender privately; the channel only sees them when DMs are closed.
  const tell = async (content: string): Promise<MentionResult> => {
    const r: Reply = { content, ephemeral: false, mentionUsers: [] };
    if (await dm(msg.author.id, r)) return { channelReply: null, dmSent: true };
    return { channelReply: r, dmSent: false };
  };
  const p = parseMention(msg.content, msg.botId);
  // Only a message that starts with @Flick is meant as a command ("thanks @Flick!" is not).
  const addressed = new RegExp(`^\\s*<@!?${msg.botId}>`).test(msg.content);
  if (!p) return addressed ? tell(t("dc.mentionUsage")) : { channelReply: null, dmSent: false };
  const target = msg.mentions.get(p.recipientId) ?? null;
  if (!target) return tell(t("dc.mentionUsage"));
  const r = await core.createIntent({
    platform: "discord",
    guildId: msg.guildId,
    channelId: msg.channelId,
    sender: msg.author,
    recipient: target,
    amountText: p.amount,
    memo: p.note,
  });
  if (!r.ok && !r.choices) return tell(r.error);
  const sent = await dm(msg.author.id, { ...commandReply(core, r), ephemeral: false });
  if (sent) return { channelReply: null, dmSent: true };
  if (r.ok) core.store.expireUndeliveredMention(r.intent.id);
  return { channelReply: { content: t("dc.dmClosed"), ephemeral: false, mentionUsers: [] }, dmSent: false };
}

function claimReply(o: ClaimOutcome): Reply {
  if (o.kind === "bind") return eph(claimText(o, "discord"), { link: { label: t("button.link"), url: o.url } });
  if (o.kind === "already_bound") {
    return eph(claimText(o, "discord"), { link: { label: t("button.rebind"), url: o.rebindUrl } });
  }
  return eph(claimText(o, "discord"));
}

/** `/claim` */
export async function handleClaim(core: BotCore, user: PlatformUser): Promise<Reply> {
  return claimReply(await core.claimFor("discord", user.id));
}

/** `/link`: a bind link, or the change-address page when already set. */
export async function handleLink(core: BotCore, user: PlatformUser): Promise<Reply> {
  return claimReply(await core.linkFor("discord", user.id));
}

export function handleHelp(core: BotCore | null = null): Reply {
  let s = t("help.discord") + "\n\n" + t("help.waiting");
  const links: LinkButton[] = [];
  if (core?.webUrl?.startsWith("https://")) {
    s += "\n\n" + t("dc.helpWeb");
    links.push(
      { label: t("welcome.web"), url: core.webUrl, emoji: "🌐" },
      { label: t("dc.mine"), url: core.webUrl + "/mine", emoji: "📬" },
    );
  }
  const invite = core?.invites.discord;
  if (invite?.startsWith("https://")) links.push({ label: t("dc.invite"), url: invite, emoji: "➕" });
  return eph(s, { links });
}

/** `/stats` */
export async function handleStats(core: BotCore): Promise<Reply> {
  try {
    const { stats, url } = await core.stats();
    const link = url ? { label: t("dc.activity"), url, emoji: "🔍" } : undefined;
    return eph(statsText(stats, ""), { link });
  } catch {
    return eph(t("err.chainDown"));
  }
}

/** `/request amount [note]` → private payment link. */
export async function handleRequest(
  core: BotCore,
  user: PlatformUser,
  amount: string,
  note: string | null,
): Promise<Reply> {
  return commandReply(core, await core.requestLink("discord", user.id, amount, note ?? ""));
}

export async function handleAmountChoice(core: BotCore, data: string, user: PlatformUser): Promise<Reply> {
  return commandReply(core, await core.chooseAmount("discord", user.id, data));
}

/** A "Claim" button under an announcement. */
export async function handleClaimButton(core: BotCore, customId: string, presser: PlatformUser): Promise<Reply> {
  if (!customId.startsWith(CLAIM_PREFIX)) return eph(t("unknownButton"));
  return claimReply(await core.claimButton("discord", customId.slice(CLAIM_PREFIX.length), presser.id));
}

const FATE_KEY: Record<Exclude<Fate, "open">, MsgKey> = {
  claimed: "ann.claimed",
  cancelled: "ann.cancelled",
  refunded: "ann.refunded",
  gone: "ann.gone",
};

/**
 * The public announcement. Waiting envelopes get
 * the honest "is waiting … the sender can cancel" line and a Claim button;
 * once settled (`fate`), the line is replaced and the button removed.
 */
export function buildAnnouncement(intent: Intent, proofUrl = "", fate?: Fate | null): Reply {
  const amount = intent.chainAmount ?? intent.amount;
  const sender = new Raw(`<@${intent.senderId}>`);
  const recipient = new Raw(`<@${intent.recipientId}>`);
  let content = md("ann.sent", { sender, amount: bold(gnot(amount)), recipient });
  if (intent.memo) content += `\n“${escapeDiscord(intent.memo)}”`;
  // Only the recipient is pinged: the sender already knows what they did.
  const reply: Reply = { content, ephemeral: false, mentionUsers: [intent.recipientId] };
  if (intent.direct) {
    reply.content += "\n" + t("ann.direct");
  } else if (fate && fate !== "open") {
    reply.content += "\n" + t(FATE_KEY[fate]);
  } else {
    reply.content += "\n" + md("ann.waiting", { recipient });
    reply.button = { label: t("button.claim"), customId: CLAIM_PREFIX + intent.id };
  }
  if (proofUrl) reply.content += `\n[${t("ann.proof")}](<${proofUrl}>)`;
  return reply;
}
