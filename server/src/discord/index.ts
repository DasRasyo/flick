// Discord adapter (discord.js v14). No privileged intents: slash commands,
// buttons, and the content of guild messages that mention the bot.

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  Routes,
  type ButtonInteraction,
  type Guild,
  type ChatInputCommandInteraction,
  type Message,
  type User,
} from "discord.js";
import { AMOUNT_PREFIX, type Announcer, type BotCore, type PlatformUser } from "../bot/core.js";
import { t } from "../bot/i18n.js";
import type { Intent } from "../bot/store.js";
import type { Logger } from "../log.js";
import { errMsg } from "../log.js";
import {
  buildAnnouncement,
  buildWelcome,
  CLAIM_PREFIX,
  HELP_BUTTON,
  confirmClosed,
  handleClaim,
  handleClaimButton,
  handleAmountChoice,
  handleFlick,
  handleHelp,
  handleLink,
  handleMention,
  handleRequest,
  handleStats,
  type Reply,
} from "./handlers.js";

function components(r: Reply) {
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (r.button) {
    row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Primary).setLabel(r.button.label).setCustomId(r.button.customId));
  }
  for (const link of r.links ?? (r.link ? [r.link] : [])) {
    const button = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(link.label).setURL(link.url);
    if (link.emoji) button.setEmoji(link.emoji);
    row.addComponents(button);
  }
  for (const choice of r.choices ?? []) {
    row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Secondary).setLabel(choice.label).setCustomId(choice.data));
  }
  return row.components.length ? [row] : [];
}

/** Message payload (for send/editReply; ephemerality is set when deferring). */
export function toPayload(r: Reply) {
  return {
    content: r.content,
    components: components(r),
    allowedMentions: { parse: [] as never[], users: r.mentionUsers ?? [] },
  };
}

function userOf(u: User, displayName?: string | null): PlatformUser {
  return { id: u.id, name: displayName || u.displayName || u.username, username: u.username, isBot: u.bot };
}

function memberName(m: unknown): string | null {
  return m && typeof m === "object" && "displayName" in m && typeof m.displayName === "string" ? m.displayName : null;
}

export async function startDiscord(core: BotCore, token: string, log: Logger): Promise<{ announcer: Announcer; stop(): Promise<void> }> {
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });

  // Only for the bot’s ephemeral responses. Interaction webhooks expire after 15 minutes.
  const briefMs = 60_000;
  const guideMs = 120_000;
  const timers = new Set<NodeJS.Timeout>();
  let stopped = false;
  function dismissLater(delay: number, remove: () => Promise<unknown>) {
    if (stopped) return;
    const timer = setTimeout(async () => {
      timers.delete(timer);
      try {
        await remove();
      } catch {
        // Already dismissed or webhook expired. Never log the interaction URL.
        log.debug("discord ephemeral cleanup skipped");
      }
    }, delay);
    timers.add(timer.unref());
  }

  const announcer: Announcer = {
    async announce(intent: Intent) {
      if (!intent.channelId) throw new Error("intent has no channel");
      const ch = await client.channels.fetch(intent.channelId);
      if (!ch || !ch.isSendable()) throw new Error("channel not sendable");
      const m = await ch.send(toPayload(buildAnnouncement(intent, core.proofUrl(intent))));
      return m.id;
    },
    async updateAnnouncement(intent, fate) {
      if (!intent.channelId || !intent.announceMsgId) return;
      const ch = await client.channels.fetch(intent.channelId);
      if (!ch || !ch.isTextBased()) throw new Error("channel not available");
      const r = buildAnnouncement(intent, core.proofUrl(intent), fate);
      // Edits never ping again: no mentions allowed.
      await ch.messages.edit(intent.announceMsgId, { ...toPayload(r), allowedMentions: { parse: [] as never[], users: [] } });
    },
    async dm(userId, text) {
      try {
        const u = await client.users.fetch(userId);
        await u.send({ content: text, allowedMentions: { parse: [] as never[] } });
        return true;
      } catch {
        return false;
      }
    },
    async closeConfirm(intent, ref, state) {
      const payload = toPayload(confirmClosed(intent, state, core.webUrl));
      const m = /^([id]):(\d+):(.+)$/.exec(ref);
      const [kind, a, b] = m ? [m[1], m[2], m[3]] : [];
      if (kind === "i" && a && b) {
        // The /flick reply: edited through the interaction webhook (valid 15 minutes).
        const route = Routes.webhookMessage(a, b, "@original");
        await client.rest.patch(route, {
          body: { content: payload.content, components: [], allowed_mentions: { parse: [] } },
          auth: false,
        });
        if (state === "done") dismissLater(briefMs, () => client.rest.delete(route, { auth: false }));
      } else if (kind === "d" && a && b) {
        // The confirm DM of the @mention form.
        const ch = await client.channels.fetch(a);
        if (!ch || !ch.isTextBased()) throw new Error("DM channel not available");
        await ch.messages.edit(b, { ...payload, components: [] });
      }
    },
  };

  /** Interaction-level permissions: can the bot post the announcement here? */
  const canPost = (i: ChatInputCommandInteraction): boolean => {
    const p = i.appPermissions;
    if (!p) return true; // unknown: try (failures are reported to the sender later)
    const need = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];
    if (i.channel?.isThread()) need.push(PermissionFlagsBits.SendMessagesInThreads);
    return p.has(need);
  };

  /** One intro in the system channel when the bot is added to a server. */
  const welcome = async (g: Guild) => {
    if (Date.now() - g.joinedTimestamp > 10 * 60_000) return; // not a fresh join
    const ch = g.systemChannel;
    const me = g.members.me;
    if (!ch || !me || !ch.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) return;
    await ch.send(toPayload(buildWelcome(core.webUrl)));
  };

  const onCommand = async (i: ChatInputCommandInteraction) => {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const me = userOf(i.user, memberName(i.member));
    let reply: Reply;
    switch (i.commandName) {
      case "flick": {
        const target = i.options.getUser("user", true);
        reply = await handleFlick(core, {
          user: me,
          guildId: i.guildId,
          channelId: i.channelId,
          target: userOf(target, memberName(i.options.getMember("user"))),
          amount: i.options.getString("amount", true),
          note: i.options.getString("note"),
          canPost: canPost(i),
        });
        break;
      }
      case "claim":
        reply = await handleClaim(core, me);
        break;
      case "link":
        reply = await handleLink(core, me);
        break;
      case "request":
        reply = await handleRequest(core, me, i.options.getString("amount", true), i.options.getString("note"));
        break;
      case "stats":
        reply = await handleStats(core);
        break;
      case "help":
      default:
        reply = handleHelp(core);
    }
    const payload = toPayload(reply);
    await i.editReply({ ...payload, flags: MessageFlags.SuppressEmbeds });
    // Preserve payment, address and amount buttons for their full usable lifetime.
    if (i.commandName === "help") dismissLater(guideMs, () => i.deleteReply());
    else if (i.commandName === "stats" || !payload.components.length) dismissLater(briefMs, () => i.deleteReply());
    if (reply.intentId) core.setConfirmRef(reply.intentId, `i:${i.applicationId}:${i.token}`);
  };

  const onButton = async (i: ButtonInteraction) => {
    if (i.customId === HELP_BUTTON) {
      await i.reply({ ...toPayload(handleHelp(core)), flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds });
      dismissLater(guideMs, () => i.deleteReply());
      return;
    }
    if (i.customId.startsWith(AMOUNT_PREFIX)) {
      await i.deferUpdate();
      const result = await handleAmountChoice(core, i.customId, userOf(i.user));
      if (!result.link) {
        const followup = await i.followUp({ ...toPayload(result), flags: MessageFlags.Ephemeral });
        if (!result.choices?.length) dismissLater(briefMs, () => i.deleteReply(followup.id));
        return;
      }
      await i.editReply(toPayload(result));
      if (result.intentId) core.setConfirmRef(result.intentId, i.inGuild()
        ? `i:${i.applicationId}:${i.token}` : `d:${i.channelId}:${i.message.id}`);
      return;
    }
    if (!i.customId.startsWith(CLAIM_PREFIX)) return;
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const reply = await handleClaimButton(core, i.customId, userOf(i.user, memberName(i.member)));
    const payload = toPayload(reply);
    await i.editReply({ ...payload, flags: MessageFlags.SuppressEmbeds });
    if (!payload.components.length) dismissLater(briefMs, () => i.deleteReply());
  };

  const onMessage = async (m: Message) => {
    if (m.author.bot || !m.inGuild() || !client.user) return;
    // Only explicit mentions of the bot in the text (not reply pings, not @everyone).
    if (!new RegExp(`<@!?${client.user.id}>`).test(m.content)) return;
    const mentions = new Map<string, PlatformUser>();
    for (const [id, u] of m.mentions.users) mentions.set(id, userOf(u, memberName(m.mentions.members?.get(id))));
    const res = await handleMention(
      core,
      {
        author: userOf(m.author, memberName(m.member)),
        guildId: m.guildId,
        channelId: m.channelId,
        content: m.content,
        botId: client.user.id,
        mentions,
      },
      async (userId, reply) => {
        try {
          const u = await client.users.fetch(userId);
          const sent = await u.send(toPayload(reply));
          if (reply.intentId) core.setConfirmRef(reply.intentId, `d:${sent.channelId}:${sent.id}`);
          return true;
        } catch {
          return false;
        }
      },
    );
    if (res.dmSent) await m.react("✉️").catch(() => undefined); // envelope: "check your DMs"
    if (res.channelReply) await m.reply(toPayload(res.channelReply));
  };

  client.on(Events.InteractionCreate, (i) => {
    const run = i.isChatInputCommand() ? onCommand(i) : i.isButton() ? onButton(i) : null;
    run?.catch(async (e) => {
      log.warn("discord interaction failed", { err: errMsg(e) });
      if (i.isRepliable()) {
        const payload = { content: t("err.generic") };
        await (i.deferred || i.replied ? i.editReply(payload) : i.reply({ ...payload, flags: MessageFlags.Ephemeral })).catch(
          () => undefined,
        );
      }
    });
  });
  client.on(Events.MessageCreate, (m) => {
    onMessage(m).catch((e) => log.warn("discord message failed", { err: errMsg(e) }));
  });
  client.on(Events.GuildCreate, (g) => {
    welcome(g).catch((e) => log.debug("discord welcome failed", { err: errMsg(e) }));
  });
  client.once(Events.ClientReady, (c) => log.info("discord ready", { bot: c.user.tag }));
  client.on(Events.Error, (e) => log.warn("discord client error", { err: errMsg(e) }));

  try {
    await client.login(token);
  } catch (e) {
    // Leave nothing running: main.ts retries with a fresh client.
    await client.destroy().catch(() => undefined);
    throw e;
  }
  return {
    announcer,
    async stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await client.destroy();
    },
  };
}
