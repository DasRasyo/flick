import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlatformUser } from "../src/bot/core.js";
import type { Intent } from "../src/bot/store.js";
import {
  buildAnnouncement,
  buildWelcome,
  CLAIM_PREFIX,
  confirmClosed,
  escapeDiscord,
  handleClaim,
  handleClaimButton,
  handleAmountChoice,
  handleFlick,
  handleHelp,
  handleLink,
  handleMention,
  handleRequest,
  handleStats,
  parseMention,
  type Reply,
} from "../src/discord/handlers.js";
import { commandDefinitions } from "../src/discord/commands.js";
import { ADDR_ALICE, ADDR_BOB, envelope, flush } from "./fakes.js";
import { alice, bob, makeCore, WEB } from "./helpers.js";

let env: ReturnType<typeof makeCore>;
afterEach(() => env?.store.close());
const BOT = "999";

describe("/flick", () => {
  it("replies ephemerally with a confirm button", async () => {
    env = makeCore();
    const r = await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: bob, amount: "5", note: "lunch" });
    expect(r.ephemeral).toBe(true);
    expect(r.content).toBe(
      "Send **5 GNOT** to **Bob**?\n“lunch”\n\nConfirm in your wallet within 15 minutes.\nUse Adena on a computer. On mobile? Run `/flick` again from Discord on your computer. Get Adena at adena.app.",
    );
    expect(r.link?.url).toMatch(new RegExp(`^${WEB}/confirm#i=[0-9a-f]{32}$`));
    const id = new URLSearchParams(new URL(r.link!.url).hash.slice(1)).get("i")!;
    expect(r.intentId).toBe(id); // the adapter remembers this reply, to replace it once sent
    expect(env.store.getIntent(id)).toMatchObject({ platform: "discord", guildId: "g", channelId: "c", senderId: "111", recipientId: "222", memo: "lunch" });
  });

  it("preserves multilingual notes inside English confirmations", async () => {
    env = makeCore();
    const r = await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: bob, amount: "5", note: "café 你好" });
    expect(r.content).toContain("Send **5 GNOT** to **Bob**?\n“café 你好”");
    expect(r.link?.label).toBe("Confirm in wallet");
    const id = new URLSearchParams(new URL(r.link!.url).hash.slice(1)).get("i")!;
    expect(env.store.getIntent(id)?.memo).toBe("café 你好");
  });

  it("never echoes user input or markdown in errors, escapes names", async () => {
    env = makeCore();
    const bad = await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: bob, amount: "[x](https://evil.example)" });
    expect(bad.content).toBe("That is not an amount. Write it like 5, 0.5 or 2.25 GNOT.");
    const evil = { id: "333", name: "**@everyone** [click](https://evil.example)" };
    const r = await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: evil, amount: "1" });
    expect(r.content).not.toContain("@everyone");
    expect(r.content).not.toContain("https://evil");
    expect(r.content).toContain("\\*\\*");
  });

  it("waits for the sender, preserves the note and accepts a choice only once", async () => {
    env = makeCore();
    const prompt = await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: bob, amount: "2,125", note: "tea" });
    expect(prompt.ephemeral).toBe(true);
    expect(prompt.link).toBeUndefined();
    expect(prompt.choices?.map(o => o.label)).toEqual(["2.125 GNOT"]);
    expect(prompt.content).toContain("2125 GNOT");
    expect(env.store.listPending()).toHaveLength(0);
    const data = prompt.choices![0]!.data;
    expect((await handleAmountChoice(env.core, data, bob)).link).toBeUndefined();
    expect((await env.core.chooseAmount("telegram", alice.id, data)).ok).toBe(false);
    const [a, b] = await Promise.all([handleAmountChoice(env.core, data, alice), handleAmountChoice(env.core, data, alice)]);
    expect(a.link?.label).toBe("Confirm in wallet");
    expect(b.link).toBeUndefined();
    expect(env.store.listPending()).toMatchObject([{ amount: 2_125_000, recipientId: bob.id, memo: "tea" }]);
  });

  it("offers both readings on requests, keeps exact values and expires stale options", async () => {
    env = makeCore();
    env.chain.bindings.set("discord:111", ADDR_BOB);
    const prompt = await handleRequest(env.core, alice, "1.000", "bill");
    expect(prompt.choices?.map(o => o.label)).toEqual(["1 GNOT", "1000 GNOT"]);
    const chosen = await handleAmountChoice(env.core, prompt.choices![1]!.data, alice);
    const url = new URL(chosen.link!.url);
    expect(url.searchParams.get("amount")).toBe("1000");
    expect(url.searchParams.get("note")).toBe("bill");
    const old = await handleRequest(env.core, alice, "2.125", null);
    env.clock.t += 900_000;
    expect((await handleAmountChoice(env.core, old.choices![0]!.data, alice)).content).toContain("no longer available");
  });

  it("shows errors ephemerally", async () => {
    env = makeCore();
    expect((await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: bob, amount: "1,000" })).content).toMatch(/Which amount/);
    expect((await handleFlick(env.core, { user: alice, guildId: null, channelId: "c", target: bob, amount: "1" })).content).toMatch(/server/);
    const self = await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: alice, amount: "1" });
    expect(self).toMatchObject({ ephemeral: true, content: expect.stringMatching(/yourself/) });
    expect(self.link).toBeUndefined();
  });

  it("refuses up front when the bot can't post the announcement in this channel", async () => {
    env = makeCore();
    const r = await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: bob, amount: "5", canPost: false });
    expect(r).toMatchObject({ ephemeral: true, content: expect.stringMatching(/^I can’t post in this channel/) });
    expect(r.link).toBeUndefined();
    expect(env.store.listPending()).toHaveLength(0);
  });

  it("the confirm reply becomes “✓ Sent” or “expired”, without a button", () => {
    const i = { recipientName: "Bob *x*", amount: 5_000_000, chainAmount: 5_000_000 } as Intent;
    expect(confirmClosed(i, "done")).toEqual({ content: "✓ Sent **5 GNOT** to **Bob \\*x\\***.", ephemeral: true, mentionUsers: [] });
    expect(confirmClosed(i, "expired").content).toContain("This confirmation expired");
    expect(confirmClosed(i, "done").link).toBeUndefined();
    expect(confirmClosed(i, "mismatch", WEB).content).toBe(
      `The amount or recipient in your wallet transaction differs from this request. Flick skipped the chat announcement. Check your payment before trying again at ${WEB}/mine`,
    );
  });

  it("welcome message for a server that just added the bot", () => {
    const intro = buildWelcome(WEB);
    expect(intro).toMatchObject({ ephemeral: false, mentionUsers: [], link: { label: "Explore Flick", url: WEB } });
    for (const phrase of ["**Hey, I’m Flick!**", "`/flick`", "Adena on a computer", "I never hold your keys", "Your friend doesn’t even need a wallet yet", "`/help`"]) {
      expect(intro.content).toContain(phrase);
    }
    expect(buildWelcome().link).toBeUndefined();
  });
});

describe("mention form", () => {
  it("parses @Flick @user amount note", () => {
    expect(parseMention(`<@${BOT}> <@222> 5 thanks a lot`, BOT)).toEqual({ recipientId: "222", amount: "5", note: "thanks a lot" });
    expect(parseMention(`<@!${BOT}> <@!222> 0.5 GNOT`, BOT)).toEqual({ recipientId: "222", amount: "0.5 GNOT", note: "" });
    expect(parseMention(`<@${BOT}> <@222> 2gnot hi`, BOT)).toEqual({ recipientId: "222", amount: "2gnot", note: "hi" });
    expect(parseMention(`<@${BOT}> hello there`, BOT)).toBeNull();
    expect(parseMention(`<@${BOT}> <@222>`, BOT)).toBeNull();
    expect(parseMention(`<@${BOT}> <@222> 1 000 thanks`, BOT)).toEqual({ recipientId: "222", amount: "1 000", note: "thanks" });
    expect(parseMention(`<@${BOT}> <@222> 5 GNOT 100 thanks`, BOT)).toEqual({ recipientId: "222", amount: "5 GNOT", note: "100 thanks" });
  });

  const msg = (content: string) => ({
    author: alice,
    guildId: "g",
    channelId: "c",
    content,
    botId: BOT,
    mentions: new Map<string, PlatformUser>([[BOT, { id: BOT, name: "Flick", isBot: true }], ["222", bob]]),
  });

  it("offers choices in a mention DM and rechecks the maximum before confirmation", async () => {
    env = makeCore();
    env.chain.cfg.maxAmount = 5_000_000_000;
    const dms: Reply[] = [];
    await handleMention(env.core, msg(`<@${BOT}> <@222> 1.000 lunch`), async (_u, r) => { dms.push(r); return true; });
    expect(dms[0]?.choices).toHaveLength(2);
    env.chain.cfg.maxAmount = 500_000_000;
    expect((await handleAmountChoice(env.core, dms[0]!.choices![1]!.data, alice)).content).toMatch(/maximum/);
    expect(env.store.listPending()).toHaveLength(0);
  });

  it("refuses <@bot> <@22> 1 000 thanks as ambiguous: the error goes to DM, no intent", async () => {
    env = makeCore();
    const dms: Reply[] = [];
    const r = await handleMention(env.core, msg(`<@${BOT}> <@222> 1 000 thanks`), async (_u, rep) => {
      dms.push(rep);
      return true;
    });
    expect(r).toEqual({ channelReply: null, dmSent: true });
    expect(dms).toHaveLength(1);
    expect(dms[0]!.content).toMatch(/could be read two ways/);
    expect(dms[0]!.link).toBeUndefined();
    expect(env.store.listPending()).toHaveLength(0);
    // DMs closed: then (and only then) the error is answered in the channel.
    const closed = await handleMention(env.core, msg(`<@${BOT}> <@222> 1 000 thanks`), async () => false);
    expect(closed.channelReply?.content).toMatch(/could be read two ways/);
  });

  it("ignores messages that only mention the bot in passing", async () => {
    env = makeCore();
    let dmCalls = 0;
    const r = await handleMention(env.core, msg(`thanks <@${BOT}>, you rock`), async () => {
      dmCalls++;
      return true;
    });
    expect(r).toEqual({ channelReply: null, dmSent: false });
    expect(dmCalls).toBe(0);
  });

  it("ignores a numeric reply to a person when Flick is mentioned later", async () => {
    env = makeCore();
    const text = `<@222> 5 minutes until the demo of <@!${BOT}>`;
    const r = await handleMention(env.core, msg(text), async () => true);
    expect(r).toEqual({ channelReply: null, dmSent: false });
    expect(env.store.listPending()).toHaveLength(0);
    expect(parseMention(text, BOT)).toBeNull();
  });

  it("uses English for the private confirmation", async () => {
    env = makeCore();
    const dms: Reply[] = [];
    await handleMention(env.core, { ...msg(`<@${BOT}> <@222> 5`) }, async (_u, rep) => {
      dms.push(rep);
      return true;
    });
    expect(dms[0]!.content).toContain("Send **5 GNOT** to **Bob**?");
  });

  it("DMs the sender the confirm link", async () => {
    env = makeCore();
    const dms: [string, Reply][] = [];
    const r = await handleMention(env.core, msg(`<@${BOT}> <@222> 5 thanks`), async (u, rep) => {
      dms.push([u, rep]);
      return true;
    });
    expect(r).toEqual({ channelReply: null, dmSent: true });
    expect(dms[0]![0]).toBe("111");
    expect(dms[0]![1].link?.url).toContain("/confirm#i=");
  });

  it("keeps /flick usable after five undelivered confirmation DMs", async () => {
    env = makeCore();
    for (let i = 0; i < 5; i++) {
      const r = await handleMention(env.core, msg(`<@${BOT}> <@222> 5`), async () => false);
      expect(r.channelReply?.content).toContain("/flick");
    }
    expect(env.store.listPending().length).toBe(0);
    const reply = await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: bob, amount: "5" });
    expect(reply.link?.label).toBe("Confirm in wallet");
    expect(env.store.listPending()).toHaveLength(1);
  });

  it("keeps an in-use confirmation if the DM acknowledgement is lost", async () => {
    env = makeCore();
    await handleMention(env.core, msg(`<@${BOT}> <@222> 5`), async (_user, reply) => {
      await env.core.setSender(reply.intentId!, { address: ADDR_ALICE });
      return false;
    });
    expect(env.store.listPending()).toMatchObject([{ senderAddress: ADDR_ALICE }]);
  });

  it("falls back to telling the sender to use /flick when DMs are closed", async () => {
    env = makeCore();
    const r = await handleMention(env.core, msg(`<@${BOT}> <@222> 5`), async () => false);
    expect(r.dmSent).toBe(false);
    expect(r.channelReply?.content).toMatch(/\/flick/);
    expect(r.channelReply?.link).toBeUndefined(); // never post the confirm link publicly
  });

  it("explains usage privately; in the channel only when DMs are closed, without pinging anyone", async () => {
    env = makeCore();
    const dms: Reply[] = [];
    const usage = await handleMention(env.core, msg(`<@${BOT}> hi`), async (_u, rep) => {
      dms.push(rep);
      return true;
    });
    expect(usage).toEqual({ channelReply: null, dmSent: true });
    expect(dms[0]!.content).toMatch(/@Flick @user 5/);
    const closed = await handleMention(env.core, msg(`<@${BOT}> hi`), async () => false);
    expect(closed.channelReply?.content).toMatch(/@Flick @user 5/);
    expect(closed.channelReply?.mentionUsers).toEqual([]);
    const toBot = await handleMention(env.core, msg(`<@${BOT}> <@${BOT}> 5`), async () => false);
    expect(toBot.dmSent).toBe(false);
    expect(toBot.channelReply?.content).toMatch(/@Flick @user 5/); // the bot's own mentions are not a recipient
  });
});

describe("claim, link, help", () => {
  it("/claim gives a bind link with consent text to an unbound user", async () => {
    env = makeCore();
    env.chain.pending.set("discord:222", { count: 2, total: 1_500_000, ids: [1, 2] });
    const r = await handleClaim(env.core, bob);
    expect(r.ephemeral).toBe(true);
    expect(r.content).toMatch(/^1\.5 GNOT is waiting for you \(2 Flicks\)\.\n\nSet a receiving address to get your Flicks\. Tap the button below/);
    expect(r.content).toContain("No wallet yet? Install the Adena browser extension on a computer at adena.app.");
    expect(r.content).toContain("Your Discord account will be publicly linked to that address on-chain.");
    expect(r.content).toContain("Flick never asks for your seed phrase or private key.");
    expect(r.content).toContain("This link works once and expires in 10 minutes. Keep it private.");
    expect(r.link?.url).toMatch(new RegExp(`^${WEB}/link#t=`));
    expect(r.content).not.toMatch(/realm/i);
  });

  it("/link with nothing waiting goes straight to the setup steps", async () => {
    env = makeCore();
    const r = await handleLink(env.core, bob);
    expect(r.content).toMatch(/^Set a receiving address to get your Flicks\. Tap the button below, then connect Adena or paste a g1… address you own\./);
    expect(r.content).toContain("This link works once and expires in 10 minutes. Keep it private.");
    expect(r.content).not.toContain("Nothing is waiting");
  });

  it("/link tells a bound user where they receive and how to change it (the page is the button)", async () => {
    env = makeCore();
    env.chain.bindings.set("discord:222", ADDR_BOB);
    const r = await handleLink(env.core, bob);
    expect(r.content).toBe(
      "Your Flicks go to g1z2pl…sjsg.\n\nTo change it, select Change address and connect your current wallet.",
    );
    expect(r.link).toEqual({ label: "Change address", url: `${WEB}/link#rebind=discord%3A222` });
  });

  it("Claim button: not yours / delivering / bind link", async () => {
    env = makeCore();
    const r = await handleFlick(env.core, { user: alice, guildId: "g", channelId: "c", target: bob, amount: "5" });
    const id = new URLSearchParams(new URL(r.link!.url).hash.slice(1)).get("i")!;
    expect((await handleClaimButton(env.core, CLAIM_PREFIX + id, alice)).content).toBe("This Flick is for someone else.");
    expect((await handleClaimButton(env.core, CLAIM_PREFIX + "0".repeat(32), bob)).content).toBe(
      "I can’t find this Flick anymore. Use /claim to see what’s waiting for you.",
    );
    const bind = await handleClaimButton(env.core, CLAIM_PREFIX + id, bob);
    expect(bind.ephemeral).toBe(true);
    expect(bind.link?.url).toContain("/link#t=");
    env.chain.bindings.set("discord:222", ADDR_BOB);
    env.chain.envelopes.set(3, envelope({ id: 3, kind: "handle", key: "discord:222", amount: 5_000_000 }));
    env.chain.pending.set("discord:222", { count: 1, total: 5_000_000, ids: [3] });
    expect((await handleClaimButton(env.core, CLAIM_PREFIX + id, bob)).content).toBe(
      "Sending 5 GNOT to your wallet. Check your balance in a minute. Use /claim to see what’s still waiting.",
    );
    await flush();
  });

  it("daily-limit (capped) line is shown in English", async () => {
    env = makeCore();
    env.chain.bindings.set("discord:222", ADDR_BOB);
    env.chain.probation.add("discord:222");
    env.chain.envelopes.set(3, envelope({ id: 3, kind: "handle", key: "discord:222" }));
    env.tx.simulateError = () => "daily bind cap reached for recently linked handles; try again later";
    expect((await handleClaim(env.core, bob)).content).toBe(
      "Your receiving address is new, so today’s safety limit is used up. Delivery can resume when the limit resets. Check /claim later.",
    );
    const retry = await handleClaim(env.core, bob);
    expect(retry.content).toContain("30 seconds");
    expect(env.tx.sends()).toHaveLength(0);
    expect((await handleClaim(env.core, { ...bob, id: "333" })).content).toMatch(/^Set a receiving address/);
  });

  it("/help, with the invite link when configured", () => {
    expect(handleHelp().content).toContain("[Built on Gno.land](https://gno.land/)");
    expect(handleHelp().content).toContain("type `/flick` and select Flick’s command");
    expect(handleHelp().content).toContain("/request amount");
    env = makeCore();
    const invite = "https://discord.com/oauth2/authorize?client_id=1";
    vi.spyOn(env.core, "invites", "get").mockReturnValue({ discord: invite, telegram: "" });
    const help = handleHelp(env.core);
    expect(help.content).toContain("`/claim` — see and collect Flicks sent to you.");
    expect(help.content).toContain("cancel a waiting payment");
    expect(help.content).not.toContain(WEB);
    expect(help.content).not.toContain(invite);
    expect(help.content).not.toContain("Thanks!`.");
    expect(help.links).toMatchObject([
      { label: "Explore Flick", url: WEB },
      { label: "My Flicks", url: WEB + "/mine" },
      { label: "Add to Server", url: invite },
    ]);
    expect(handleHelp().links).toEqual([]);
    expect(handleHelp().content).not.toContain("My Flicks");
  });

  it("/stats and /request", async () => {
    env = makeCore();
    const st = await handleStats(env.core);
    expect(st.content).toContain("Flick on Gno.land\n\n14.3 GNOT delivered\nPayments delivered · 19\nWaiting to be claimed · 1\nLinked chat accounts · ");
    expect(st.ephemeral).toBe(true);
    expect(st.link).toBeUndefined();
    const realm = "https://onyx.testnets.gno.land/r/example/flick";
    vi.spyOn(env.core, "realmUrl").mockReturnValue(realm);
    const live = await handleStats(env.core);
    expect(live.content).toBe(st.content);
    expect(live.link).toMatchObject({ label: "View on-chain activity", url: realm });
    const none = await handleRequest(env.core, bob, "5", null);
    expect(none.content).toMatch(/receiving address/);
    env.chain.bindings.set("discord:222", ADDR_BOB);
    const r = await handleRequest(env.core, bob, "5", "pizza");
    expect(r.ephemeral).toBe(true);
    expect(r.content).toContain("Your request for **5 GNOT** is ready");
    // Short address in the text; Discord keeps the raw URL line under it.
    expect(r.content).toContain("the GNOT goes to g1z2pl…sjsg.\n" + WEB + "/pay?");
    expect(r.content).not.toContain(ADDR_BOB + ".");
    expect(r.link?.url).toMatch(new RegExp(`^${WEB}/pay\\?to=${ADDR_BOB}&amount=5&ref=[A-Za-z0-9_-]{12}&note=pizza$`));
  });
});

describe("announcement", () => {
  const intent = (p: Partial<Intent>): Intent => ({
    id: "a".repeat(32), platform: "discord", guildId: "g", channelId: "c", replyTo: null, senderId: "111", senderName: "Alice",
    recipientId: "222", recipientName: "Bob", senderAddress: null, amount: 5_000_000, memo: "", status: "confirmed", createdAt: 1,
    confirmedAt: 2, chainAmount: 5_000_000, envelopeId: 4, direct: false, announcedAt: null, announceAttempts: 0,
    senderUsername: null, recipientUsername: null, announceMsgId: null, envelopeExpires: null, fate: "open",
    fateEdited: false, fateAttempts: 0, nudgedAt: null, fateScanned: null, ...p,
  });

  it("has an honest waiting line, a Claim button and an on-chain proof link", () => {
    const r = buildAnnouncement(intent({ memo: "for *lunch* @everyone" }), "http://127.0.0.1:8888/r/test/flick:e/4");
    expect(r.content).toMatch(/^✉️ <@111> sent \*\*5 GNOT\*\* to <@222>/);
    expect(r.content).toContain("\\*lunch\\*");
    expect(r.content).not.toContain("@everyone");
    expect(r.content).toContain(
      "\n<@222>, tap Claim to collect your GNOT for free. Need a wallet? I’ll help you get started.\nThe sender can cancel until you claim.",
    );
    expect(r.content.match(/5 GNOT/g)).toHaveLength(1); // the amount is said once
    expect(r.content).toContain("\n[View on-chain record](<http://127.0.0.1:8888/r/test/flick:e/4>)");
    expect(r.button).toEqual({ label: "Claim", customId: CLAIM_PREFIX + "a".repeat(32) });
    expect(r.mentionUsers).toEqual(["222"]); // the sender is shown but not pinged
    expect(r.ephemeral).toBe(false);
  });

  it.each([
    ["claimed", "✓ Claimed"],
    ["cancelled", "Cancelled by the sender."],
    ["refunded", "Expired and refunded to the sender."],
  ] as const)("after the fate is known (%s): replaced line, no button", (fate, line) => {
    const r = buildAnnouncement(intent({}), "", fate);
    expect(r.content).toContain("\n" + line);
    expect(r.content).not.toContain("waiting");
    expect(r.button).toBeUndefined();
  });

  it("says delivered when direct", () => {
    const r = buildAnnouncement(intent({ direct: true, envelopeId: 0 }));
    expect(r.content).toContain("✓ Delivered directly to the recipient’s wallet.");
    expect(r.button).toBeUndefined();
  });

  it("escapes markdown", () => {
    expect(escapeDiscord("a_b*c`d")).toBe("a\\_b\\*c\\`d");
  });

  it("breaks URLs so a name or note can't become a link", () => {
    for (const s of ["https://evil.x", "see HTTP://evil.x/path", "[x](https://evil.x)"]) {
      const out = escapeDiscord(s);
      expect(out, s).not.toMatch(/https?:\/\//i);
      expect(out.replace(/\\/g, ""), s).not.toMatch(/https?:\/\//i); // not even once markdown unescapes it
      expect(out, s).toContain("/​/");
    }
  });
});

describe("command definitions", () => {
  it("registers flick, claim, link, request, stats, help in English only", () => {
    const defs = commandDefinitions();
    expect(defs.map((d) => d.name)).toEqual(["flick", "claim", "link", "request", "stats", "help"]);
    for (const d of defs) {
      expect(d.description_localizations).toBeUndefined();
      for (const option of d.options ?? []) {
        expect(option.name_localizations).toBeUndefined();
        expect(option.description_localizations).toBeUndefined();
      }
    }
    expect(defs[3]!.options?.map((o) => [o.name, o.required ?? false])).toEqual([["amount", true], ["note", false]]);
    const flick = defs[0]!;
    expect(flick.options?.map((o) => [o.name, o.required ?? false])).toEqual([["user", true], ["amount", true], ["note", false]]);
  });
});
