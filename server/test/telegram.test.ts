import { afterEach, describe, expect, it } from "vitest";
import type { Intent } from "../src/bot/store.js";
import {
  buildAnnouncement,
  CLAIM_PREFIX,
  escapeHtml,
  handleClaim,
  handleClaimCallback,
  handleGroupFlick,
  handleAmountChoice,
  handleHelp,
  handleLink,
  handlePrivateText,
  handleRequest,
  handleStats,
  handleStart,
  parseFlickCommand,
  parseRequestCommand,
  START_CLAIM,
  START_CONFIRM,
  START_HELP,
  START_LINK,
  START_REQUEST,
  confirmClosed,
  DM_REACTION,
  ERROR_REACTION,
  welcomeOnJoin,
  type Deps,
  type TgReply,
} from "../src/telegram/handlers.js";
import { ADDR_BOB, envelope, flush } from "./fakes.js";
import { alice, bob, makeCore, WEB } from "./helpers.js";

import { replyTarget } from "../src/telegram/index.js";

let env: ReturnType<typeof makeCore>;
afterEach(() => env?.store.close());

function deps(open = true) {
  const sent: [string, TgReply][] = [];
  const d: Deps = {
    botUsername: "FlickBot",
    dm: async (u, r) => {
      if (!open) return false;
      sent.push([u, r]);
      return true;
    },
  };
  return { d, sent };
}

const group = (text: string, replyTo: typeof bob | null = bob) => ({
  chatId: "-100123",
  chatType: "supergroup" as const,
  messageId: 42,
  from: alice,
  text,
  replyTo,
});

describe("group reply metadata", () => {
  const msg = { reply_to_message: undefined, message_id: 10, date: 123, chat: { type: "group" as const, id: -100123, title: "Builders" },
    from: { id: 222, is_bot: false, first_name: "Bob" } };

  it.each([["Great guide!", "/flick"], ["/stats@FlickBot", "/flick@FlickBot"]])("confirms one payment for a reply to %s", async (text, command) => {
    env = makeCore();
    const { d, sent } = deps();
    const { target } = replyTarget({ reply_to_message: { ...msg, text } });
    const r = await handleGroupFlick(env.core, { ...group(command + " 10 Great work!"), replyTo: target }, d);
    expect(r?.react).toBe(DM_REACTION);
    expect(sent).toHaveLength(1);
    expect(sent[0]![1].html).toContain("to <b>Bob</b>");
    expect(env.store.listPending()).toHaveLength(1);
  });

  it("deduplicates concurrent updates for the same command", async () => {
    env = makeCore();
    const { d, sent } = deps();
    const run = () => handleGroupFlick(env.core, group("/flick 10 Great work!"), d);
    const results = await Promise.all([run(), run()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(env.store.listPending()).toHaveLength(1);
  });

  it("does not infer an author from missing replies, topic headers or quotes", async () => {
    env = makeCore();
    const { d, sent } = deps();
    expect(replyTarget({ reply_to_message: { ...msg, forum_topic_created: { name: "Topic", icon_color: 1 } } }).reason).toBe("topic_header");
    expect(replyTarget({ reply_to_message: { ...msg, from: undefined } }).reason).toBe("missing_author");
    const r = await handleGroupFlick(env.core, group("/flick 10 Great work!", replyTarget({}).target), d);
    expect(r?.react).toBe(ERROR_REACTION);
    expect(r?.html).not.toMatch(/Great work|10/);
    expect(sent).toHaveLength(1);
    expect(sent[0]![1].html).toContain("No payment was started.");
    expect(sent[0]![1].html).toContain("Reply on a new message");
    expect(sent[0]![1].html).toContain("message access");
    expect(sent[0]![1].html).toContain("<code>/stats@FlickBot</code>");
    expect(sent[0]![1].html).toContain("<code>/flick</code>");
    expect(sent[0]![1].buttons).toBeUndefined();
    expect(env.store.listPending()).toHaveLength(0);
  });
});

describe("parseFlickCommand", () => {
  it("parses amount and note", () => {
    expect(parseFlickCommand("/flick 5 thanks")).toEqual({ amount: "5", note: "thanks" });
    expect(parseFlickCommand("/flick@FlickBot 0,5 GNOT for coffee beans")).toEqual({ amount: "0,5 GNOT", note: "for coffee beans" });
    expect(parseFlickCommand("/flick")).toBeNull();
    expect(parseFlickCommand("/flickx 5")).toBeNull();
  });

  it("keeps a space-grouped amount together so it is refused as ambiguous", () => {
    expect(parseFlickCommand("/flick 1 000 thanks")).toEqual({ amount: "1 000", note: "thanks" });
    expect(parseFlickCommand("/flick 1 000")).toEqual({ amount: "1 000", note: "" });
    expect(parseFlickCommand("/flick 1 000.5 x")).toEqual({ amount: "1 000", note: ".5 x" });
    expect(parseRequestCommand("/request 2 500 rent")).toEqual({ amount: "2 500", note: "rent" });
    // Not a grouping: 2 or 4 digits, a GNOT suffix, or a decimal amount.
    expect(parseFlickCommand("/flick 5 10 thanks")).toEqual({ amount: "5", note: "10 thanks" });
    expect(parseFlickCommand("/flick 5 2024 memories")).toEqual({ amount: "5", note: "2024 memories" });
    expect(parseFlickCommand("/flick 5 GNOT 100 thanks")).toEqual({ amount: "5 GNOT", note: "100 thanks" });
    expect(parseFlickCommand("/flick 1.5 000")).toEqual({ amount: "1.5", note: "000" });
  });
});

describe("ambiguous chat amounts", () => {
  it("keeps the original recipient and reply for a private choice", async () => {
    env = makeCore();
    const { d, sent } = deps();
    await handleGroupFlick(env.core, group("/flick 2.125 GNOT hello"), d);
    const prompt = sent[0]![1];
    expect(prompt.buttons?.map(o => o.text)).toEqual(["2.125 GNOT"]);
    expect(env.store.listPending()).toHaveLength(0);
    const picked = await handleAmountChoice(env.core, alice, prompt.buttons![0]!.callbackData!);
    expect(picked.buttons![0]!.url).toContain("/confirm#");
    expect(env.store.getIntent(picked.intentId!)).toMatchObject({ amount: 2_125_000, recipientId: bob.id, memo: "hello", replyTo: "42" });
  });

  it("opens a sender-only choice in private chat when DMs are unavailable", async () => {
    env = makeCore();
    const { d } = deps(false);
    const prompt = await handleGroupFlick(env.core, group("/flick 1,000"), d);
    const payload = new URL(prompt!.buttons![0]!.url!).searchParams.get("start")!;
    expect(payload).toMatch(/^amount_[0-9a-f]{32}_0$/);
    expect((await handleStart(env.core, bob, payload))[0]?.buttons).toBeUndefined();
    expect((await handleStart(env.core, alice, payload))[0]?.intentId).toBeTruthy();
    expect(env.store.listPending()).toMatchObject([{ amount: 1_000_000 }]);
  });

  it("preserves an exact three-decimal request and its note", async () => {
    env = makeCore();
    env.chain.bindings.set("telegram:111", ADDR_BOB);
    const prompt = await handleRequest(env.core, alice, "/request 2,125 lunch", true, deps().d);
    expect(prompt.buttons?.map(o => o.text)).toEqual(["2.125 GNOT", "2125 GNOT"]);
    const r = await handleAmountChoice(env.core, alice, prompt.buttons![0]!.callbackData!);
    const url = new URL(r.buttons![0]!.url!);
    expect(url.searchParams.get("amount")).toBe("2.1250");
    expect(url.searchParams.get("note")).toBe("lunch");
  });

  it("/flick 1 000 thanks and /request 2 500 rent are refused, never read as 1 or 2 GNOT", async () => {
    env = makeCore();
    const { d, sent } = deps();
    const r = await handleGroupFlick(env.core, group("/flick 1 000 thanks"), d);
    expect(r).toMatchObject({ react: ERROR_REACTION }); // the error went to the private chat
    expect(sent).toHaveLength(1);
    expect(sent[0]![1].html).toMatch(/could be read two ways/);
    expect(sent[0]![1].buttons).toBeUndefined();
    expect(env.store.listPending()).toHaveLength(0);
    sent.length = 0;
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    const q = await handleRequest(env.core, bob, "/request 2 500 rent", true, d);
    expect(q.html).toMatch(/could be read two ways/);
    const ambiguous = await handleRequest(env.core, bob, "/request 2 500 kira", true, d);
    expect(ambiguous.html).toMatch(/read two ways/);
  });
});

describe("group /flick", () => {
  it("DMs the sender the confirm link", async () => {
    env = makeCore();
    const { d, sent } = deps();
    const r = await handleGroupFlick(env.core, group("/flick 5 thanks"), d);
    // The group only gets a reaction (the text is the fallback when reactions are off).
    expect(r).toEqual({ html: "I sent you a private message to confirm.", react: DM_REACTION });
    expect(sent).toHaveLength(1);
    expect(sent[0]![0]).toBe("111");
    const url = sent[0]![1].buttons![0]!.url!;
    expect(sent[0]![1].intentId).toBe(new URLSearchParams(new URL(url).hash.slice(1)).get("i"));
    expect(url).toMatch(new RegExp(`^${WEB}/confirm#i=[0-9a-f]{32}$`));
    const intent = env.store.getIntent(new URLSearchParams(new URL(url).hash.slice(1)).get("i")!)!;
    expect(intent).toMatchObject({ platform: "telegram", channelId: "-100123", replyTo: "42", recipientId: "222", amount: 5_000_000, memo: "thanks" });
  });

  it("recovers all five sends in a private chat with only their remaining time", async () => {
    env = makeCore();
    const { d } = deps(false);
    for (let amount = 1; amount <= 5; amount++) {
      await handleGroupFlick(env.core, { ...group(`/flick ${amount}`), messageId: amount }, d);
      env.clock.t += 1000;
    }
    env.clock.t += 890_000;
    const replies = await handleStart(env.core, alice, START_CONFIRM);
    expect(replies).toHaveLength(5);
    expect(new Set(replies.map((r) => r.intentId)).size).toBe(5);
    expect(replies[0]!.html).toContain("within 9 seconds");
    expect(replies[4]!.html).toContain("within 5 seconds");
    env.clock.t += 5000;
    const later = await handleStart(env.core, alice, START_CONFIRM);
    expect(later).toHaveLength(4);
    expect(later[3]!.html).toContain("within 1 second.");
  });

  it("asks to start the bot (deep link, no intent id) when DMs are impossible", async () => {
    env = makeCore();
    const { d } = deps(false);
    const r = await handleGroupFlick(env.core, group("/flick 5"), d);
    expect(r?.buttons?.[0]?.url).toBe(`https://t.me/FlickBot?start=${START_CONFIRM}`);
    expect(r?.html).not.toMatch(/[0-9a-f]{32}/);
    // After /start flick in private, the sender gets the confirm link.
    const replies = await handleStart(env.core, alice, START_CONFIRM);
    expect(replies[0]!.buttons![0]!.url).toContain("/confirm#i=");
    // Someone else starting the bot gets nothing of Alice's.
    expect((await handleStart(env.core, bob, START_CONFIRM))[0]!.buttons).toBeUndefined();
  });

  it.each([
    ["a channel post (sender_chat)", { senderChat: true }],
    ["an automatic forward", { automaticForward: true }],
    ["a bot", { isBot: true }],
    ["Telegram (777000)", { id: "777000" }],
    ["the channel bot", { id: "136817688" }],
    ["an anonymous admin", { id: "1087968824" }],
  ])("refuses a reply to %s with a friendly message", async (_n, patch) => {
    env = makeCore();
    const { d, sent } = deps();
    const r = await handleGroupFlick(env.core, group("/flick 5", { ...bob, ...patch }), d);
    expect(r?.react).toBe(ERROR_REACTION);
    expect(sent).toHaveLength(1);
    expect(sent[0]![1].html).toMatch(/^Reply to a person’s message/);
    expect(env.store.listPending()).toHaveLength(0);
    // Bot not started: answered in the group instead.
    const g = await handleGroupFlick(env.core, group("/flick 5", { ...bob, ...patch }), deps(false).d);
    expect(g?.react).toBeUndefined();
    expect(g?.html).toMatch(/^Reply to a person’s message/);
  });

  it("refuses a /flick posted as an anonymous admin or channel", async () => {
    env = makeCore();
    const { d } = deps();
    expect((await handleGroupFlick(env.core, { ...group("/flick 5"), fromSenderChat: true }, d))?.html).toMatch(/anonymous admin/);
    expect((await handleGroupFlick(env.core, { ...group("/flick 5"), from: { id: "1087968824", name: "Group" } }, d))?.html).toMatch(/anonymous admin/);
  });

  it("keeps the original note in the English Adena confirmation", async () => {
    env = makeCore();
    const { d, sent } = deps();
    await handleGroupFlick(env.core, group("/flick 5 tea"), d);
    expect(sent[0]![1].html).toBe(
      "Send <b>5 GNOT</b> to <b>Bob</b>?\n“tea”\n\nConfirm in your wallet within 15 minutes.\nOpen this chat in Telegram Desktop or at web.telegram.org on a computer with Adena. Get the extension at adena.app.",
    );
    expect(sent[0]![1].buttons![0]!.text).toBe("Confirm in wallet");
  });

  it("requires a reply and a valid amount (answered in the group when the bot can't DM)", async () => {
    env = makeCore();
    const { d, sent } = deps(false);
    expect((await handleGroupFlick(env.core, group("/flick 5", null), d))?.html).toContain("<code>/stats@FlickBot</code>");
    expect((await handleGroupFlick(env.core, group("/flick abc"), d))?.html).toMatch(/not an amount/);
    expect((await handleGroupFlick(env.core, group("/flick 1.000"), d))?.html).toMatch(/Which amount/);
    expect((await handleGroupFlick(env.core, group("/flick <b>x</b>"), d))?.html).not.toContain("<b>x");
    expect((await handleGroupFlick(env.core, group("/flick 5", alice), d))?.html).toMatch(/yourself/);
    expect((await handleGroupFlick(env.core, { ...group("/flick 5"), chatType: "private" }, d))?.html).toMatch(/in a group/);
    expect(sent).toHaveLength(0);
    expect(env.store.listPending()).toHaveLength(0);
  });

  it("typos don't use up the send limit", async () => {
    env = makeCore();
    const { d } = deps();
    for (let i = 0; i < 12; i++) await handleGroupFlick(env.core, group("/flick abc"), d);
    const { d: d2, sent } = deps();
    expect((await handleGroupFlick(env.core, group("/flick 5"), d2))?.react).toBe(DM_REACTION);
    expect(sent[0]![1].buttons?.[0]?.url).toContain("/confirm#i=");
  });
});

describe("Claim callback", () => {
  async function intentId() {
    const { d, sent } = deps();
    await handleGroupFlick(env.core, group("/flick 5"), d);
    return new URLSearchParams(new URL(sent[0]![1].buttons![0]!.url!).hash.slice(1)).get("i")!;
  }

  it("rejects other users", async () => {
    env = makeCore();
    const id = await intentId();
    const { d } = deps();
    expect(await handleClaimCallback(env.core, CLAIM_PREFIX + id, alice, d)).toEqual({ text: "This Flick is for someone else.", showAlert: true });
  });

  it("DMs the bind link to the recipient", async () => {
    env = makeCore();
    const id = await intentId();
    const { d, sent } = deps();
    const a = await handleClaimCallback(env.core, CLAIM_PREFIX + id, bob, d);
    expect(a.showAlert).toBe(false);
    expect(sent[0]![0]).toBe("222");
    expect(sent[0]![1].buttons![0]!.url).toMatch(new RegExp(`^${WEB}/link#t=`));
    expect(sent[0]![1].html).toContain("Your Telegram account will be publicly linked to that address on-chain.");
  });

  it("opens the private chat in one tap when the bot can't DM yet", async () => {
    env = makeCore();
    const id = await intentId();
    const a = await handleClaimCallback(env.core, CLAIM_PREFIX + id, bob, deps(false).d);
    expect(a).toEqual({
      text: "Open @FlickBot in a private chat and press Start to get your link.",
      showAlert: false,
      url: `https://t.me/FlickBot?start=${START_CLAIM}`,
    });
    // Its Start (/start claim) sends the bind link.
    expect((await handleStart(env.core, bob, START_CLAIM))[0]!.buttons?.[0]?.url).toContain("/link#t=");
  });

  it("on a new receiving address: a short toast, the daily-limit explanation in private", async () => {
    env = makeCore();
    const id = await intentId();
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    env.chain.probation.add("telegram:222");
    env.chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: "telegram:222", amount: 5_000_000 }));
    const { d, sent } = deps();
    const a = await handleClaimCallback(env.core, CLAIM_PREFIX + id, bob, d);
    expect(a).toEqual({ text: "Sending 5 GNOT to your wallet. Check your balance in a minute. Use /claim to see what’s still waiting.", showAlert: false });
    expect(sent[0]![1].html).toContain("daily limit");
    await flush();
  });

  it("delivers when already bound", async () => {
    env = makeCore();
    const id = await intentId();
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    env.chain.envelopes.set(1, envelope({ id: 1, kind: "handle", key: "telegram:222", amount: 5_000_000 }));
    const a = await handleClaimCallback(env.core, CLAIM_PREFIX + id, bob, deps().d);
    expect(a).toEqual({ text: "Sending 5 GNOT to your wallet. Check your balance in a minute. Use /claim to see what’s still waiting.", showAlert: false });
    await flush();
  });
});

describe("private commands", () => {
  it("/claim and /link in private give a bind link; in groups they redirect", async () => {
    env = makeCore();
    const c = await handleClaim(env.core, bob, true, "FlickBot");
    expect(c.buttons?.[0]?.url).toContain("/link#t=");
    expect((await handleClaim(env.core, bob, false, "FlickBot")).buttons?.[0]?.url).toBe(`https://t.me/FlickBot?start=${START_CLAIM}`);
    const g = await handleLink(env.core, bob, false, "FlickBot");
    expect(g.buttons?.[0]?.url).toBe(`https://t.me/FlickBot?start=${START_LINK}`);
    expect((await handleStart(env.core, bob, "claim"))[0]!.buttons?.[0]?.url).toContain("/link#t=");
    expect((await handleStart(env.core, bob, ""))[0]!.html).toContain("/claim");
    expect((await handleStart(env.core, bob, START_HELP))[0]!.html).toContain("/claim");
    expect((await handleStart(env.core, bob, START_REQUEST))[0]!.html).toBe("To request 5 GNOT for lunch, send /request 5 lunch.");
  });

  it("/start link after a group /link: the change-address page for a bound user (not “nothing waiting”)", async () => {
    env = makeCore();
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    const [r] = await handleStart(env.core, bob, START_LINK);
    expect(r!.buttons).toEqual([{ text: "Change address", url: `${WEB}/link#rebind=telegram%3A222` }]);
  });

  it("/link when already set: rebind page; English consent", async () => {
    env = makeCore();
    const consent = await handleLink(env.core, bob, true, "FlickBot");
    expect(consent.html).toContain("Your Telegram account will be publicly linked");
    expect(consent.html).not.toContain("Nothing is waiting");
    expect(consent.buttons?.[0]?.text).toBe("Set my receiving address");
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    const r = await handleLink(env.core, bob, true, "FlickBot");
    expect(r.html).toBe(
      "Your Flicks go to g1z2pl…sjsg.\n\nTo change it, select Change address and connect your current wallet.",
    );
    expect(r.buttons).toEqual([{ text: "Change address", url: `${WEB}/link#rebind=telegram%3A222` }]);
  });

  it("/help in a group is short, with a button to the full guide in private", () => {
    env = makeCore();
    const g = handleHelp(env.core, "FlickBot", false);
    const intro = welcomeOnJoin("left", "member", "group", "FlickBot", WEB)!;
    expect(g.html).not.toBe(intro.html);
    expect(intro.html).toContain("<code>/flick</code> followed by the amount");
    expect(intro.html).not.toContain("@FlickBot");
    const guide = handleHelp(env.core, "FlickBot").html;
    for (const text of [g.html, intro.html, guide]) {
      expect(text).toContain("No admin rights needed.");
      expect(text).toContain("Telegram sends me group messages");
      expect(text).toContain("ignore unrelated messages and don’t store them");
    }
    expect(guide).toContain("For example, <code>/flick 5</code> or <code>/flick 12.5 Thanks!</code>");
    expect(guide).toContain("<code>/flick@FlickBot 5</code>");
    expect(guide.indexOf("/flick 5")).toBeLessThan(guide.indexOf("/flick@FlickBot"));
    expect(handleHelp(env.core).html).not.toContain("/flick@");
    expect(g.html).toContain("/stats");
    expect(g.buttons).toEqual(intro.buttons);
    expect(g.html).not.toContain("/mine");
    expect(g.buttons).toEqual([{ text: "Get Started", url: `https://t.me/FlickBot?start=${START_HELP}` }, { text: "Explore Flick", url: WEB }]);
  });

  it("plain text in the private chat points to /help; groups, commands and empty text are ignored", () => {
    expect(handlePrivateText("hello", "private")).toEqual({ html: "Try /help for a quick guide to sending and receiving GNOT." });
    expect(handlePrivateText("hello", "private")?.html).toBe("Try /help for a quick guide to sending and receiving GNOT.");
    expect(handlePrivateText("hello", "group")).toBeNull();
    expect(handlePrivateText("hello", "supergroup")).toBeNull();
    expect(handlePrivateText("/unknown", "private")).toBeNull();
    expect(handlePrivateText("   ", "private")).toBeNull();
  });

  it("welcome only when the bot is added to a group", () => {
    const intro = welcomeOnJoin("left", "member", "supergroup")!;
    expect(intro.html).toContain("<b>Hey, I’m Flick!</b>");
    expect(intro.html).toContain("<code>/flick</code> followed by the amount");
    expect(intro.html).toContain("Adena on a computer. I never hold your keys.");
    expect(intro.buttons).toBeUndefined();
    expect(welcomeOnJoin("kicked", "administrator", "group")?.html).toContain("Flick");
    expect(welcomeOnJoin("left", "member", "group")?.html).toContain("<b>Your friend doesn’t even need a wallet yet.</b>");
    expect(welcomeOnJoin("member", "administrator", "group")).toBeNull(); // promoted, not added
    expect(welcomeOnJoin("member", "left", "group")).toBeNull();
    expect(welcomeOnJoin("left", "member", "private")).toBeNull();
    expect(welcomeOnJoin("left", "member", "channel")).toBeNull();
  });

  it("the confirm DM becomes “✓ Sent” or “expired”", () => {
    const i = { recipientName: "Bob <i>", amount: 2_500_000, chainAmount: 2_500_000 } as Intent;
    expect(confirmClosed(i, "done")).toEqual({ html: "✓ Sent <b>2.5 GNOT</b> to <b>Bob &lt;i&gt;</b>." });
    expect(confirmClosed(i, "expired")).toEqual({ html: "This confirmation expired. Check your wallet first. To try again, reply to the recipient’s message with /flick." });
    expect(confirmClosed(i, "mismatch", WEB)).toEqual({
      html: `The amount or recipient in your wallet transaction differs from this request. Flick skipped the chat announcement. Check your payment before trying again at ${WEB}/mine`,
    });
  });

  it("/help with an add-to-group link; /stats; /request in a group goes to DM", async () => {
    env = makeCore();
    expect(handleHelp(env.core, "FlickBot").html).toContain("Add Flick to your group at https://t.me/FlickBot?startgroup=flick");
    expect(handleHelp(env.core, "FlickBot").html).toContain('<a href="https://gno.land/">Built on Gno.land</a>');
    expect((await handleStats(env.core)).html).toContain("Flick on Gno.land\n\n14.3 GNOT delivered\nPayments delivered · 19");
    expect(handleHelp(env.core, "FlickBot").html).toContain(`Send GNOT by private link or request a payment at ${WEB}\nCancel a waiting payment`);
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    const { d, sent } = deps();
    const g = await handleRequest(env.core, bob, "/request@FlickBot 3 pizza <b>", false, d);
    expect(g).toEqual({ html: "I sent you the payment link in a private message.", react: DM_REACTION });
    expect(sent[0]![1].html).toContain("Your request for <b>3 GNOT</b> is ready");
    // Short address, no raw URL line: the button carries the link (escaped note included).
    expect(sent[0]![1].html).toBe("Your request for <b>3 GNOT</b> is ready.\n\nShare the link to get paid. Once the payer confirms in Adena, the GNOT goes to g1z2pl…sjsg.");
    expect(sent[0]![1].buttons?.[0]?.url).toContain("note=pizza+%3Cb%3E");
    expect(handleHelp(env.core, "FlickBot").html).toContain(
      `/claim — see and collect Flicks sent to you.`,
    );
    expect(handleHelp(env.core, "FlickBot").html).toContain(
      `Cancel a waiting payment at ${WEB}/mine with the wallet you sent from.`,
    );
    const priv = await handleRequest(env.core, bob, "/request", true, d);
    expect(priv.html).toBe("To request 5 GNOT for lunch, send /request 5 lunch.");
  });

  it("/request in a group: an error is answered as such, never “I sent you the link”", async () => {
    env = makeCore();
    const { d, sent } = deps();
    const none = await handleRequest(env.core, bob, "/request 5", false, d); // no receiving address yet
    expect(none.html).toMatch(/^You don’t have a receiving address yet/);
    expect(none.react).toBeUndefined();
    env.chain.bindings.set("telegram:222", ADDR_BOB);
    expect((await handleRequest(env.core, bob, "/request abc", false, d)).html).toMatch(/not an amount/);
    expect(sent).toHaveLength(0);
    // Can't DM: the button opens the private chat on /request (not /claim).
    const c = await handleRequest(env.core, bob, "/request 5", false, deps(false).d);
    expect(c.buttons?.[0]?.url).toBe(`https://t.me/FlickBot?start=${START_REQUEST}`);
  });
});

describe("announcement", () => {
  const intent = (p: Partial<Intent>): Intent => ({
    id: "b".repeat(32), platform: "telegram", guildId: null, channelId: "-1", replyTo: "42", senderId: "111", senderName: "Alice <script>",
    recipientId: "222", recipientName: "Bob", senderAddress: null, amount: 250_000, memo: "a & b", status: "confirmed", createdAt: 1,
    confirmedAt: 2, chainAmount: 250_000, envelopeId: 3, direct: false, announcedAt: null, announceAttempts: 0,
    senderUsername: null, recipientUsername: null, announceMsgId: null, envelopeExpires: null, fate: "open",
    fateEdited: false, fateAttempts: 0, nudgedAt: null, fateScanned: null, ...p,
  });
  it("mentions both users, escapes HTML and adds a Claim callback button", () => {
    const r = buildAnnouncement(intent({ recipientName: "Bob <i>" }), "https://gno.land/r/x/flick:e/3");
    expect(r.html).toContain('<a href="tg://user?id=111">Alice &lt;script&gt;</a> sent <b>0.25 GNOT</b> to <a href="tg://user?id=222">Bob &lt;i&gt;</a>');
    expect(r.html).toContain("a &amp; b");
    expect(r.html).toContain(
      "\nBob &lt;i&gt;, tap Claim to collect your GNOT for free. Need a wallet? I’ll help you get started.\nThe sender can cancel until you claim.",
    );
    expect(r.html).toContain('\n<a href="https://gno.land/r/x/flick:e/3">View on-chain record</a>');
    expect(r.buttons).toEqual([{ text: "Claim", callbackData: CLAIM_PREFIX + "b".repeat(32) }]);
    expect(Buffer.byteLength(r.buttons![0]!.callbackData!)).toBeLessThanOrEqual(64);
  });
  it.each([
    ["gnoland-1", "FlickGNOTBot", "/mainnet/link#t="],
    ["onyx-1", "FlickOnyxBot", "/link#t="],
  ])("offers a private claim path on %s even if the group button is hidden", async (chainId, bot, linkPath) => {
    env = makeCore({ chainId });
    env.chain.pending.set("telegram:222", { ids: [7, 9], count: 2, total: 2_100_000 });
    const r = buildAnnouncement(intent({ recipientName: "Bob <i>" }), "https://gno.land/r/x/flick:e/7", "open", bot);
    expect(r.html).toContain("Bob &lt;i&gt;, tap Claim");
    expect(r.html).toContain(`<a href="https://t.me/${bot}?start=claim">Claim your GNOT here</a>`);
    expect(r.html).toContain(`<code>/claim</code> to @${bot} in a private chat`);
    expect(r.html).toContain("The sender can cancel until you claim.");
    expect(r.html).toContain("View on-chain record");
    expect(r.html).not.toMatch(/#t=|#i=|\{\w+\}/);
    expect(r.buttons).toEqual([{ text: "Claim", callbackData: CLAIM_PREFIX + "b".repeat(32) }]);

    const payload = new URL(r.html.match(/href="(https:\/\/t\.me\/[^"]+)"/)![1]!).searchParams.get("start")!;
    const [recipient] = await handleStart(env.core, bob, payload, bot);
    expect(recipient!.html).toContain("2.1 GNOT is waiting for you (2 Flicks)");
    expect(recipient!.buttons![0]!.url!.startsWith(WEB + linkPath)).toBe(true);
    const [other] = await handleStart(env.core, alice, payload, bot);
    expect(other!.html).not.toContain("2.1 GNOT");
    expect(env.tx.sends()).toHaveLength(0);
  });
  it.each(["claimed", "cancelled", "refunded", "gone"] as const)("removes all claim options when %s", (fate) => {
    const r = buildAnnouncement(intent({}), "", fate, "FlickGNOTBot");
    if (fate === "cancelled") expect(r.html).toContain("\nCancelled by the sender.");
    expect(r.html).not.toMatch(/start=claim|\/claim|@FlickGNOTBot|tap Claim/);
    expect(r.buttons).toBeUndefined();
  });

  it("direct delivery has no button", () => {
    const r = buildAnnouncement(intent({ direct: true, envelopeId: 0 }), "", null, "FlickOnyxBot");
    expect(r.html).toContain("✓ Delivered directly to the recipient’s wallet.");
    expect(r.html).not.toMatch(/start=claim|\/claim|@FlickOnyxBot/);
    expect(r.buttons).toBeUndefined();
  });
  it("escapeHtml", () => {
    expect(escapeHtml(`<a href="x">&</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
  });
});
