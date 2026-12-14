import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, Events, MessageFlags, type Interaction } from "discord.js";
import { Bot, type Transformer } from "grammy";
import { startDiscord, toPayload } from "../src/discord/index.js";
import { buildWelcome } from "../src/discord/handlers.js";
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
  expect(content).toContain(WEB + "/mine");
  expect(content).not.toMatch(/#i=|#t=|\{\w+\}/);
}

describe("bot walkthroughs", () => {
  afterEach(() => vi.restoreAllMocks());

  it("Discord routes Get Started and /help to the same private guide and responds to all six commands", async () => {
    const { core, store, chain, tx } = makeCore();
    let client!: Client;
    vi.spyOn(Client.prototype, "login").mockImplementation(async function (this: Client) {
      client = this;
      return "offline";
    });
    const adapter = await startDiscord(core, "offline", silentLogger);
    try {
      const row = toPayload(buildWelcome(WEB)).components[0]!.toJSON().components;
      expect(row).toMatchObject([{ label: "Get Started" }, { label: "Explore Flick", url: WEB }]);
      const first = row[0]!;
      if (!("custom_id" in first)) throw Error("Missing guide action");
      const reply = vi.fn(async (_payload: { content: string; flags: number }) => {});
      client.emit(Events.InteractionCreate, {
        isChatInputCommand: () => false, isButton: () => true, customId: first.custom_id, reply,
      } as unknown as Interaction);
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
      const guide = reply.mock.calls[0]![0].content;
      checkGuide(guide);

      async function run(commandName: string) {
        const deferReply = vi.fn(async () => {});
        const editReply = vi.fn(async (_payload: ReturnType<typeof toPayload>) => {});
        client.emit(Events.InteractionCreate, {
          isChatInputCommand: () => true, commandName, guildId: "1", channelId: "2",
          user: { id: "111", username: "Sam" }, options: {
            getUser: () => ({ id: "222", username: "Alex" }), getMember: () => null,
            getString: (key: string) => key === "amount" ? "5" : "Thanks",
          }, deferReply, editReply,
        } as unknown as Interaction);
        await vi.waitFor(() => expect(editReply).toHaveBeenCalledOnce(), { interval: 5 });
        expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        return editReply.mock.calls[0]![0];
      }
      expect((await run("help")).content).toBe(guide);
      expect((await run("stats")).content).toContain("GNOT delivered");
      for (const cmd of ["link", "claim"]) expect((await run(cmd)).content).toContain("publicly linked");
      expect((await run("request")).content).toContain("/link");
      chain.bindings.set("discord:111", ADDR_BOB);
      expect((await run("request")).content).toContain(WEB + "/pay?");
      expect((await run("flick")).content).toContain("Send **5 GNOT** to **Alex**?");
      expect(tx.sends()).toHaveLength(0);
    } finally {
      await adapter.stop();
      store.close();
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
    await startTelegram(core, "offline", silentLogger);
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
      expect(tx.sends()).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
