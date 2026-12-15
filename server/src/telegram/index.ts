// Telegram adapter (grammY, long polling). With group privacy disabled,
// ordinary group messages also arrive. Only handle commands in group chats.

import { Bot, GrammyError, InlineKeyboard, type Context } from "grammy";
import type { User, Message } from "grammy/types";
import { AMOUNT_PREFIX, MAX_OPEN_INTENTS_PER_SENDER, type Announcer, type BotCore, type PlatformUser } from "../bot/core.js";
import type { Intent } from "../bot/store.js";
import type { Logger } from "../log.js";
import { errMsg, tokenSecrets } from "../log.js";
import { RateLimiter } from "../util/ratelimit.js";
import type { ReactionTypeEmoji } from "grammy/types";
import {
  buildAnnouncement,
  CLAIM_PREFIX,
  confirmClosed,
  handleClaim,
  handleClaimCallback,
  handleAmountChoice,
  handleGroupFlick,
  handleHelp,
  handleLink,
  handlePrivateText,
  handleRequest,
  handleStart,
  handleStats,
  escapeHtml,
  START_CONFIRM,
  welcomeOnJoin,
  type Deps,
  type TgReply,
} from "./handlers.js";

function keyboard(r: TgReply): InlineKeyboard | undefined {
  if (!r.buttons?.length) return undefined;
  const kb = new InlineKeyboard();
  for (const b of r.buttons) {
    if (b.url) kb.url(b.text, b.url);
    else if (b.callbackData) kb.text(b.text, b.callbackData);
  }
  return kb;
}

export function sendOptions(r: TgReply, replyTo?: number) {
  const kb = keyboard(r);
  return {
    parse_mode: "HTML" as const,
    link_preview_options: { is_disabled: true },
    ...(kb ? { reply_markup: kb } : {}),
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
  };
}

function userOf(u: User): PlatformUser {
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || "someone";
  return { id: String(u.id), name, username: u.username ?? null, isBot: u.is_bot };
}

/** Only an in-chat reply with an identifiable author can select a recipient. */
export function replyTarget(message: Pick<Message, "reply_to_message" | "external_reply">) {
  const rm = message.reply_to_message;
  if (message.external_reply) return { reason: "external", target: null };
  if (!rm) return { reason: "missing_reply", target: null };
  if (rm.forum_topic_created) return { reason: "topic_header", target: null };
  if (!rm.from) return { reason: "missing_author", target: null };
  return { reason: null, target: {
    ...userOf(rm.from), senderChat: Boolean(rm.sender_chat), automaticForward: Boolean(rm.is_automatic_forward),
  } };
}

export async function startTelegram(core: BotCore, token: string, log: Logger, initTimeoutMs = 45_000): Promise<{ announcer: Announcer; stop(): Promise<void> }> {
  // grammY's default request timeout is 500 s, and bot.init() retries network
  // errors silently and forever: an unreachable Telegram would hang the start
  // without a word. Bounded here; main.ts logs and retries failed starts.
  const bot = new Bot(token, { client: { timeoutSeconds: 30 } });
  try {
    // (grammY types AbortSignal from its own fetch shim; the runtime object is the same.)
    await bot.init(AbortSignal.timeout(initTimeoutMs) as unknown as Parameters<typeof bot.init>[0]);
  } catch (e) {
    throw new Error(`Telegram API unreachable or token refused (getMe): ${errMsg(e, tokenSecrets(token))}`);
  }
  const botUsername = bot.botInfo.username ?? "";

  const dm: Deps["dm"] = async (userId, reply) => {
    try {
      const m = await bot.api.sendMessage(userId, reply.html, sendOptions(reply));
      if (reply.intentId) core.setConfirmRef(reply.intentId, `${m.chat.id}:${m.message_id}`);
      return true;
    } catch (e) {
      if (e instanceof GrammyError && (e.error_code === 403 || e.error_code === 400)) return false;
      throw e;
    }
  };
  const deps: Deps = { botUsername, dm };

  const announcer: Announcer = {
    async announce(intent: Intent) {
      if (!intent.channelId) throw new Error("intent has no chat");
      const r = buildAnnouncement(intent, core.proofUrl(intent), intent.fate, botUsername);
      const m = await bot.api.sendMessage(intent.channelId, r.html, sendOptions(r, intent.replyTo ? Number(intent.replyTo) : undefined));
      return String(m.message_id);
    },
    async updateAnnouncement(intent, fate) {
      if (!intent.channelId || !intent.announceMsgId) return;
      const r = buildAnnouncement(intent, core.proofUrl(intent), fate, botUsername);
      // No reply_markup: the Claim button is removed.
      await bot.api.editMessageText(intent.channelId, Number(intent.announceMsgId), r.html, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      });
    },
    async dm(userId, text) {
      return dm(userId, { html: escapeHtml(text) });
    },
    async closeConfirm(intent, ref, state) {
      const m = /^(-?\d+):(\d+)$/.exec(ref);
      if (!m) return;
      const r = confirmClosed(intent, state, core.webUrl);
      // No reply_markup: the "Confirm in wallet" button is removed.
      await bot.api.editMessageText(m[1]!, Number(m[2]), r.html, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    },
  };

  /** "Start a private chat to confirm" prompts left in groups, removed once the sender starts the bot. */
  const startPrompts = new Map<string, Array<{ chat: number; msg: number }>>();

  const reply = async (ctx: Context, r: TgReply) => {
    if (r.react && ctx.msg && ctx.chat?.type !== "private") {
      try {
        await ctx.react(r.react as ReactionTypeEmoji["emoji"]);
        return;
      } catch {
        // Reactions turned off in this chat: fall back to the short text.
      }
    }
    const m = await ctx.reply(r.html, sendOptions(r, ctx.msg?.message_id));
    if (r.intentId) core.setConfirmRef(r.intentId, `${m.chat.id}:${m.message_id}`);
    return m;
  };
  const isPrivate = (ctx: Context) => ctx.chat?.type === "private";

  bot.command("flick", async (ctx) => {
    if (!ctx.from || !ctx.chat || !ctx.msg) return;
    const { target, reason } = replyTarget(ctx.msg);
    if (reason && !isPrivate(ctx)) log.warn("telegram reply unavailable", { reason });
    const r = await handleGroupFlick(
      core,
      {
        chatId: String(ctx.chat.id),
        chatType: ctx.chat.type,
        messageId: ctx.msg.message_id,
        from: userOf(ctx.from),
        fromSenderChat: Boolean(ctx.msg.sender_chat),
        text: ctx.msg.text ?? "",
        replyTo: target,
      },
      deps,
    );
    if (!r) return;
    const m = await reply(ctx, r);
    if (m && r.buttons?.some((b) => b.url?.endsWith(`?start=${START_CONFIRM}`))) {
      const key = String(ctx.from.id);
      const list = startPrompts.get(key) ?? [];
      list.push({ chat: m.chat.id, msg: m.message_id });
      if (startPrompts.size > 5_000) startPrompts.clear();
      startPrompts.set(key, list.slice(-MAX_OPEN_INTENTS_PER_SENDER));
    }
  });
  bot.command("start", async (ctx) => {
    if (!ctx.from || !isPrivate(ctx)) return;
    const payload = ctx.match.trim();
    for (const r of await handleStart(core, userOf(ctx.from), payload, botUsername)) await reply(ctx, r);
    if (payload === START_CONFIRM) {
      // The group no longer needs the "start a private chat" prompt.
      for (const p of startPrompts.get(String(ctx.from.id)) ?? []) {
        await bot.api.deleteMessage(p.chat, p.msg).catch(() => undefined);
      }
      startPrompts.delete(String(ctx.from.id));
    }
  });
  bot.command("claim", async (ctx) => {
    if (!ctx.from) return;
    await reply(ctx, await handleClaim(core, userOf(ctx.from), isPrivate(ctx), botUsername));
  });
  bot.command("link", async (ctx) => {
    if (!ctx.from) return;
    await reply(ctx, await handleLink(core, userOf(ctx.from), isPrivate(ctx), botUsername));
  });
  bot.command("request", async (ctx) => {
    if (!ctx.from || !ctx.msg || ctx.msg.sender_chat) return;
    await reply(ctx, await handleRequest(core, userOf(ctx.from), ctx.msg.text ?? "", isPrivate(ctx), deps));
  });
  bot.command("stats", async (ctx) => {
    await reply(ctx, await handleStats(core));
  });
  bot.command("help", async (ctx) => {
    await reply(ctx, handleHelp(core, botUsername, isPrivate(ctx)));
  });
  bot.callbackQuery(new RegExp(`^${AMOUNT_PREFIX}`), async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!isPrivate(ctx) || !ctx.chat || !ctx.msg) return;
    const r = await handleAmountChoice(core, userOf(ctx.from), ctx.callbackQuery.data);
    if (!r.buttons) {
      await reply(ctx, r);
      return;
    }
    await ctx.editMessageText(r.html, sendOptions(r));
    if (r.intentId) core.setConfirmRef(r.intentId, `${ctx.chat.id}:${ctx.msg.message_id}`);
  });
  bot.callbackQuery(new RegExp(`^${CLAIM_PREFIX}`), async (ctx) => {
    const a = await handleClaimCallback(core, ctx.callbackQuery.data, userOf(ctx.from), deps);
    await ctx.answerCallbackQuery({ text: a.text, show_alert: a.showAlert, ...(a.url ? { url: a.url } : {}) });
  });
  // Anything else typed in the private chat (registered after the commands,
  // which don't pass messages on): one pointer to /help per user and minute.
  const textHintLimit = new RateLimiter(1, 60_000);
  bot.on("message:text", async (ctx) => {
    if (!ctx.from || ctx.from.is_bot || ctx.msg.via_bot || ctx.chat.type !== "private") return;
    const r = handlePrivateText(ctx.msg.text, "private");
    if (!r || !textHintLimit.take(String(ctx.from.id))) return;
    await reply(ctx, r);
  });
  bot.on("my_chat_member", async (ctx) => {
    const u = ctx.myChatMember;
    const r = welcomeOnJoin(u.old_chat_member.status, u.new_chat_member.status, u.chat.type, botUsername, core.webUrl);
    if (r) await bot.api.sendMessage(u.chat.id, r.html, sendOptions(r));
  });
  bot.catch((err) => log.warn("telegram handler failed", { err: errMsg(err.error) }));

  await bot.api.setMyCommands([
    { command: "flick", description: "Reply to a message with /flick and an amount in GNOT" },
    { command: "claim", description: "See and collect Flicks sent to you" },
    { command: "link", description: "Set or change your receiving address" },
    { command: "request", description: "Get a payment link: /request 5 lunch" },
    { command: "stats", description: "Flick totals, read from the chain" },
    { command: "help", description: "How Flick works" },
  ]);
  // Remove the command override registered by earlier versions.
  await bot.api.deleteMyCommands({ language_code: "tr" })
    .catch((e) => log.warn("telegram legacy command cleanup failed", { err: errMsg(e, tokenSecrets(token)) }));
  // grammY retries network errors while polling; it only stops on errors such
  // as a revoked token or a second instance polling with the same token.
  bot
    .start({
      // Leave time for the HTTP response before the 30 s client deadline.
      timeout: 20,
      allowed_updates: ["message", "callback_query", "my_chat_member"],
      onStart: () => log.info("telegram ready", { bot: botUsername }),
    })
    .catch((e) => log.error("telegram polling stopped", { err: errMsg(e, tokenSecrets(token)) }));
  return {
    announcer,
    async stop() {
      await bot.stop();
    },
  };
}
