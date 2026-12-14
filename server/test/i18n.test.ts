import { describe, expect, it } from "vitest";
import { amountError, gnot } from "../src/bot/core.js";
import { MESSAGES, render, Raw, t } from "../src/bot/i18n.js";
import { claimText, pendingLine, statsText } from "../src/bot/text.js";
import { buildAnnouncement as dcAnnouncement } from "../src/discord/handlers.js";
import { buildAnnouncement as tgAnnouncement } from "../src/telegram/handlers.js";

describe("i18n", () => {
  const en = MESSAGES;

  it("has nonempty English messages", () => {
    for (const k of Object.keys(en) as (keyof typeof en)[]) {
      expect(en[k].trim().length, k).toBeGreaterThan(0);
    }
  });

  it("brand and wording rules", () => {
    for (const [k, v] of Object.entries(en)) {
      expect(v, k).not.toMatch(/realm/i); // "on-chain contract" for users
      expect(v, k).not.toMatch(/\bGno\s?Flick|GnoFlick/);
      expect(v, k).not.toMatch(/\b(beer|wine|drink|cheers|toast|shot|bar)\b|🍺|🍻|🥂|🍷|🍸|🥃/i);
      expect(v.replace(/\{\w+\}/g, ""), k).not.toMatch(/\btransfers?\b|\benvelopes?\b/i);
    }
  });

  it("lets the sender choose the amount in both welcome messages", () => {
    for (const intro of [t("welcome.telegram"), t("welcome.discord")]) {
      expect(intro).toContain("/flick");
      expect(intro).toContain("GNOT");
      expect(intro).not.toMatch(/\/flick\s+\d|\d+\s+GNOT/);
    }
  });

  it("required texts", () => {
    expect(t("claim.bindIntro")).toBe(
      "Set a receiving address to get your Flicks. Tap the button below, then connect Adena or paste a g1… address you own.\n\nNo wallet yet? Install the Adena browser extension on a computer at adena.app.",
    );
    expect(t("consent", { platform: "Discord", minutes: 10 })).toBe(
      "Your Discord account will be publicly linked to that address on-chain.\n\nThis link works once and expires in 10 minutes. Keep it private. Flick never asks for your seed phrase or private key.",
    );
    expect(t("claim.delivering", { amount: "5 GNOT" })).toBe(
      "Sending 5 GNOT to your wallet. Check your balance in a minute. Use /claim to see what’s still waiting.",
    );
    expect(t("claim.relayBusy")).toBe("I’m processing other payments. Try /claim again in a minute.");
    expect(t("err.paused")).toBe("New payments are paused. Use /claim to see what’s waiting for you.");
    expect(t("claim.notYours")).toBe("This Flick is for someone else.");
    expect(t("claim.unknown")).toBe("I can’t find this Flick anymore. Use /claim to see what’s waiting for you.");
    expect(t("dm.received", { amount: "1 GNOT", address: "g1ab…cd" })).toBe(
      "✓ 1 GNOT arrived at g1ab…cd.\n\nWant to pass it on? Use `/flick` in a server with Flick.",
    );
    // Never asks for secrets; a user with no wallet is pointed to Adena, not to a seed phrase.
    expect(en["claim.bindIntro"]).toContain("adena.app");
    expect(en.consent).toMatch(/seed phrase/);
    expect(en["confirm.adenaTelegram"]).toContain("adena.app");
    expect(en["confirm.adenaDiscord"]).toContain("adena.app");
  });

  it("typographic apostrophes and no server-side jargon", () => {
    for (const [k, v] of Object.entries(en)) {
      expect(v, k).not.toContain("'");
      expect(v, k).not.toMatch(/\brelay\b|gas money|on this server/i);
    }
  });

  it("texts shown in Telegram callback alerts fit the 200-character limit", () => {
    for (const k of ["claim.probation", "claim.capped", "claim.busy", "claim.relayBusy", "claim.delivering", "claim.feeTooLow", "claim.unfunded", "claim.notYours", "claim.unknown", "tg.cantDm"] as const) {
      expect(t(k, { bot: "FlickBot", address: "g1abcd…wxyz", amount: "1000000 GNOT" }).length, k).toBeLessThanOrEqual(200);
    }
    expect(t("claim.nothingWaiting", { address: "g1abcd…wxyz" }).length).toBeLessThanOrEqual(200);
  });

  it("render escapes parameters and literals separately, keeps Raw", () => {
    const esc = (s: string) => s.replace(/</g, "&lt;");
    expect(render("ann.sent", { sender: "<x>", amount: new Raw("<b>1</b>"), recipient: "y" }, esc, esc)).toBe(
      "✉️ &lt;x> sent <b>1</b> to y",
    );
  });

  it("amount and fee texts", () => {
    expect(t("amount.ambiguous")).toBe(
      "This amount could be read two ways. Write 1000 for a thousand, 1.5 for one and a half, or 2.1250 for 2.125.",
    );
    expect(t("claim.feeTooLow")).toBe(
      "Network fees are too high to deliver your Flicks right now. Try /claim again later. After expiry, a Flick may be refunded to the sender.",
    );
    expect(t("ann.gone")).toBe("No longer waiting.");
  });

  it("gnot() writes amounts with a decimal point and no grouping", () => {
    expect(gnot(2_125_000)).toBe("2.125 GNOT");
    expect(gnot(1_000_000_000_000n)).toBe("1000000 GNOT");
    expect(gnot(500_000)).toBe("0.5 GNOT");
    expect(gnot(5_000_000)).toBe("5 GNOT");
  });

  it("every bot text with an amount uses a decimal point", () => {
    expect(pendingLine(2, 2_125_000)).toBe("2.125 GNOT is waiting for you (2 Flicks).");
    expect(claimText({ kind: "delivering", amount: 1_500_000, probation: false }, "telegram")).toMatch(/^Sending 1.5 GNOT/);
    expect(statsText({ envelopes: 1, open: 0, delivered: 2_500_000, deliveries: 1, senders: 1, handles: 1 }, "")).toContain("2.5 GNOT");
    expect(amountError({ ok: false, code: "min", error: "", limit: 100_000n })).toBe("The minimum is 0.1 GNOT.");
    const intent = {
      id: "a".repeat(32), platform: "telegram", guildId: null, channelId: "c", replyTo: null, senderId: "1", senderName: "Alice",
      senderUsername: null, recipientId: "2", recipientName: "Bob", recipientUsername: null, senderAddress: null,
      amount: 2_125_000, memo: "", status: "confirmed", createdAt: 0, confirmedAt: 0, chainAmount: 2_125_000, envelopeId: 3,
      direct: false, announcedAt: null, announceAttempts: 0, announceMsgId: null, envelopeExpires: null, fate: null,
      fateEdited: false, fateAttempts: 0, nudgedAt: null, fateScanned: null,
    } as const;
    expect(tgAnnouncement({ ...intent }).html).toContain("<b>2.125 GNOT</b> to <a href=\"tg://user?id=2\">Bob</a>");
    expect(dcAnnouncement({ ...intent, platform: "discord" }).content).toContain("**2.125 GNOT** to");
    expect(tgAnnouncement({ ...intent }, "", "gone").html).toContain("No longer waiting.");
  });
});
