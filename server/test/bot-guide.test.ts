import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, Events, MessageFlags, Routes, type Interaction } from "discord.js";
import { Bot, type Transformer } from "grammy";
import { startDiscord, toPayload } from "../src/discord/index.js";
import { buildWelcome, CLAIM_PREFIX, HELP_BUTTON } from "../src/discord/handlers.js";
import { startTelegram } from "../src/telegram/index.js";
import { silentLogger } from "../src/log.js";
import { makeCore, WEB } from "./helpers.js";
import { ADDR_BOB } from "./fakes.js";

// Exercise the registered event handlers with local SDK events and no network calls.
function checkGuide(content: string) {
  for (const command of ["/stats", "/flick", "/link", "/claim", "/request"]) {
    expect(content).toContain(command);
  }
  expect(content).toContain("No wallet needed");
  expect(content).toContain("Adena");
  expect(content).not.toMatch(/#i=|#t=|\{\w+\}/);
}

describe("bot walkthroughs", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function offlineDiscord() {
    const env = makeCore();
    let client!: Client;
    vi.spyOn(Client.prototype, "login").mockImplementation(async function (this: Client) {
      client = this;
      return "offline";
    });
    const adapter = await startDiscord(env.core, "offline", silentLogger);
    vi.useFakeTimers();
    async function send(commandName: string, customId?: string, amount = "5") {
      const deleteReply = vi.fn(async () => {});
      const deferReply = vi.fn();
      const editReply = vi.fn(async (_payload: ReturnType<typeof toPayload>) => {});
      client.emit(Events.InteractionCreate, {
        isChatInputCommand: () => !customId, isButton: () => !!customId, customId, commandName,
        applicationId: "777", token: "offline", guildId: "1", channelId: "2",
        user: { id: "111", username: "Sam" }, options: {
          getUser: () => ({ id: "222", username: "Alex" }), getMember: () => null,
          getString: (key: string) => key === "amount" ? amount : "Thanks",
        }, deferReply, editReply, reply: editReply, deleteReply,
      } as unknown as Interaction);
      await vi.advanceTimersByTimeAsync(0);
      expect(editReply).toHaveBeenCalledOnce();
      const payload = editReply.mock.calls[0]![0];
      if (customId === HELP_BUTTON) {
        expect(payload).toMatchObject({ flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds });
      } else {
        expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(payload).toMatchObject({ flags: MessageFlags.SuppressEmbeds });
      }
      return { deleteReply, ...payload };
    }
    async function stop() {
      await adapter.stop();
      env.store.close();
    }
    return { ...env, client, adapter, send, stop };
  }

  it("Discord routes Get Started and /help to the same private guide and responds to all six commands", async () => {
    const { core, chain, tx, send, stop } = await offlineDiscord();
    try {
      const row = toPayload(buildWelcome(WEB)).components[0]!.toJSON().components;
      expect(row).toMatchObject([{ label: "Get Started", custom_id: HELP_BUTTON }, { label: "Explore Flick", url: WEB }]);
      const guide = await send("", HELP_BUTTON);
      checkGuide(guide.content);
      const help = await send("help");
      expect(help.content).toBe(guide.content);
      expect(help.components[0]!.toJSON().components).toMatchObject([
        { label: "Explore Flick", url: WEB, emoji: { name: "🌐" } },
        { label: "My Flicks", url: WEB + "/mine", emoji: { name: "📬" } },
      ]);
      const realm = "https://onyx.testnets.gno.land/r/example/flick";
      vi.spyOn(core, "realmUrl").mockReturnValue(realm);
      const stats = await send("stats");
      expect(stats.content).toContain("GNOT delivered");
      expect(stats.components[0]!.toJSON().components).toMatchObject([{ label: "View on-chain activity", url: realm }]);
      for (const cmd of ["link", "claim"]) expect((await send(cmd)).content).toContain("publicly linked");
      expect((await send("request")).content).toContain("/link");
      chain.bindings.set("discord:111", ADDR_BOB);
      expect((await send("request")).content).toContain(WEB + "/pay?");
      expect((await send("flick")).content).toContain("Send **5 GNOT** to **Alex**?");
      expect(tx.sends()).toHaveLength(0);
    } finally {
      await stop();
    }
  });

  it("dismisses stats and notices after one minute and both guides after two", async () => {
    const { send, stop } = await offlineDiscord();
    try {
      const guide = await send("help");
      const started = await send("", HELP_BUTTON);
      const stats = await send("stats");
      const info = await send("", CLAIM_PREFIX + "0".repeat(32));
      info.deleteReply.mockRejectedValueOnce(Error("already dismissed"));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(stats.deleteReply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(stats.deleteReply).toHaveBeenCalledOnce();
      expect(info.deleteReply).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(guide.deleteReply).not.toHaveBeenCalled();
      expect(started.deleteReply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(guide.deleteReply).toHaveBeenCalledOnce();
      expect(started.deleteReply).toHaveBeenCalledOnce();
    } finally {
      await stop();
    }
  });

  it("cancels outstanding cleanup timers at shutdown", async () => {
    const { send, stop } = await offlineDiscord();
    const last = await send("stats");
    await stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(last.deleteReply).not.toHaveBeenCalled();
  });

  it("keeps actionable replies and warnings and only cleans up the successful sender receipt", async () => {
    const { core, chain, store, client, adapter, send, stop } = await offlineDiscord();
    try {
      const ref = vi.spyOn(core, "setConfirmRef");
      const patch = vi.spyOn(client.rest, "patch").mockResolvedValue({});
      const remove = vi.spyOn(client.rest, "delete").mockResolvedValue(undefined);
      const link = await send("link");
      const claim = await send("claim");
      chain.bindings.set("discord:111", ADDR_BOB);
      const request = await send("request");
      const choices = await send("flick", undefined, "2,125");
      const pending = await send("flick");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(remove).not.toHaveBeenCalled();
      const [id, original] = ref.mock.calls[0]!;
      const intent = store.getIntent(id)!;
      const close = adapter.announcer.closeConfirm!;
      await close(intent, "i:777:warning", "mismatch");
      await close(intent, "i:777:expired", "expired");
      await close(intent, original, "done");
      expect(patch).toHaveBeenCalledWith(Routes.webhookMessage("777", "offline", "@original"),
        expect.objectContaining({ body: expect.objectContaining({ content: expect.stringContaining("✓ Sent") }) }));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(remove).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(remove).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledWith(Routes.webhookMessage("777", "offline", "@original"), { auth: false });
      for (const action of [link, claim, request, choices, pending]) {
        expect(action.components).toHaveLength(1);
        expect(action.deleteReply).not.toHaveBeenCalled();
      }
    } finally {
      await stop();
    }
  });

  it("Telegram routes group help through Get Started, keeps payment links private and handles all six commands", async () => {
    const { core, store, chain, tx } = makeCore();
    const messages: { chat_id: number | string; text: string; reply_markup?: { inline_keyboard: { url: string }[][] } }[] = [];
    let bot!: Bot;
    vi.spyOn(Bot.prototype, "init").mockImplementation(async function (this: Bot) {
      bot = this;
      this.botInfo = { id: 33, is_bot: true, username: "FlickBot", first_name: "Flick" } as Bot["botInfo"];
      this.api.config.use((async (_prev, method, data) => {
        if (method === "sendMessage") messages.push(data as typeof messages[number]);
        return { ok: true, result: method === "sendMessage" ? { chat: { id: 111 }, message_id: 17 } : true };
      }) as Transformer);
    });
    vi.spyOn(Bot.prototype, "start").mockResolvedValue();
    const log = vi.fn();
    const { announcer } = await startTelegram(core, "offline", { ...silentLogger, debug: log, info: log, warn: log, error: log });
    let id = 0;
    async function run(text: string, group = false) {
      const chat = group ? { id: -10, type: "group" as const, title: "Test" } : { id: 111, type: "private" as const, first_name: "Sam" };
      const count = messages.length;
      await bot.handleUpdate({ update_id: ++id, message: {
        chat, message_id: id, date: 1, text, from: { id: 111, is_bot: false, first_name: "Sam" },
        entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }],
        ...(group && text.startsWith("/flick") ? { reply_to_message: {
          chat, message_id: 11, date: 1, reply_to_message: undefined, text: "Hello", from: { id: 222, is_bot: false as const, first_name: "Alex" },
        }} : {}),
      } });
      expect(messages).toHaveLength(count + 1);
      return messages.at(-1)!;
    }
    try {
      // With privacy mode disabled, grammY also sees unrelated group conversations.
      const changes = () => store.db.prepare("SELECT total_changes() AS n").get();
      const before = changes();
      log.mockClear();
      for (const type of ["group", "supergroup"] as const) {
        await bot.handleUpdate({ update_id: ++id, message: {
          chat: { id: -10, type, title: "Test" }, message_id: id, date: 1,
          text: "Have you seen the new guide?", from: { id: 111, is_bot: false, first_name: "Sam" },
        } });
      }
      expect(changes()).toEqual(before);
      expect(log).not.toHaveBeenCalled();
      expect(messages).toHaveLength(0);
      const group = await run("/help@FlickBot", true);
      expect(group.chat_id).toBe(-10);
      expect(group.text).not.toContain("@FlickBot");
      expect(group.text).toContain("<code>/flick 5</code>");
      const row = group.reply_markup!.inline_keyboard[0]!;
      expect(row[1]!.url).toBe(WEB);
      const start = new URL(row[0]!.url);
      expect(start.pathname).toBe("/FlickBot");
      expect(start.searchParams.get("start")).toBe("help");
      const guide = await run("/start " + start.searchParams.get("start"));
      expect(guide.chat_id).toBe(111);
      checkGuide(guide.text);
      expect(guide.text).toContain(WEB + "/mine");
      expect((await run("/help")).text).toBe(guide.text);
      expect((await run("/stats")).text).toContain("GNOT delivered");
      expect((await run("/stats@FlickBot", true)).text).toContain("GNOT delivered");
      for (const cmd of ["link", "claim"]) {
        const redirect = await run("/" + cmd, true);
        expect(redirect.reply_markup!.inline_keyboard[0]![0]!.url).toBe("https://t.me/FlickBot?start=" + cmd);
        expect((await run("/start " + cmd)).text).toContain("publicly linked");
      }
      expect((await run("/request 5 lunch")).text).toContain("/link");
      chain.bindings.set("telegram:111", ADDR_BOB);
      for (const [command, path] of [["/request 5 lunch", "/pay?"], ["/flick 5", "/confirm#"], ["/flick 12.5 Thanks!", "/confirm#"], ["/flick@FlickBot 5", "/confirm#"]] as const) {
        const dm = await run(command, true);
        expect(String(dm.chat_id)).toBe("111");
        if (command.includes("12.5")) expect(dm.text).toContain("<b>12.5 GNOT</b>");
        expect(dm.reply_markup!.inline_keyboard[0]![0]!.url).toContain(WEB + path);
      }
      const intent = core.openIntentsOf("telegram", "111")[0]!;
      await announcer.announce({ ...intent, status: "confirmed", envelopeId: 7, direct: false });
      const announcement = messages.at(-1)!;
      expect(String(announcement.chat_id)).toBe("-10");
      expect(announcement.text).toContain('href="https://t.me/FlickBot?start=claim"');
      expect(announcement.reply_markup!.inline_keyboard[0]![0]).toMatchObject({ text: "Claim", callback_data: "claim:" + intent.id });
      expect(tx.sends()).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
