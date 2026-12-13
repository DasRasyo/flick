// English bot messages. Escape user content for the destination platform.
export const MESSAGES = {
  // createIntent errors
  "err.botRecipient": "Bots can’t receive GNOT. Pick a person.",
  "err.self": "You can’t flick yourself.",
  "err.badRecipient": "That user can’t receive GNOT here.",
  "err.tooMany": "Too many requests. Try again in a minute.",
  "err.tooManyOpen": "You already have {max} sends waiting for your confirmation. Confirm them or let them expire first.",
  "err.memoTooLong": "The note is too long: keep it to about {max} characters (emoji count more).",
  "err.memoChars": "The note contains invisible or control characters. Please use plain text.",
  "err.chainDown": "The chain is not reachable right now. Try again shortly.",
  "err.paused": "Sending new Flicks is paused for now. Anything already sent to you can still be collected with /claim.",
  "err.notConfigured": "Setting a receiving address isn’t available right now. Please try again later.",
  "err.accountUnsupported": "This account can’t use Flick.",
  "err.generic": "Something went wrong. Please try again.",
  // amounts (never echo the user’s input)
  "amount.missing": "Amount is missing.",
  "amount.tooLong": "That amount is too long.",
  "amount.notAmount": "That is not an amount. Write it like 5, 0.5 or 2.25 GNOT.",
  "amount.incomplete": "That amount is not complete. Write it like 5, 0.5 or 2.25 GNOT.",
  "amount.choose": "Which amount did you mean?",
  "amount.unavailable": "{amount} is outside the allowed range ({min} to {max}).",
  "amount.stale": "This choice is no longer available. Please run the command again.",
  "amount.ambiguous":
    "This amount could be read two ways. Write 1000 for a thousand, 1.5 for one and a half, or 2.1250 for 2.125.",
  "amount.decimals": "GNOT has at most 6 decimals.",
  "amount.zero": "Amount must be more than 0.",
  "amount.min": "The minimum is {amount}.",
  "amount.max": "The maximum is {amount}.",
  // confirm
  "confirm.prompt": "Send {amount} to {name}? Confirm in your wallet within {timeLeft}.",
  "confirm.promptNote": "Send {amount} to {name} with the note “{note}”? Confirm in your wallet within {timeLeft}.",
  "confirm.adenaTelegram":
    "Adena runs on a computer: open this chat in Telegram Desktop or web.telegram.org and click the button there. No Adena yet? adena.app",
  "confirm.adenaDiscord": "Adena runs on a computer: on a phone, run `/flick` again from Discord on your computer. No Adena yet? adena.app",
  "confirm.button": "Confirm in wallet",
  "confirm.done": "Sent ✓ {amount} to {name}.",
  "confirm.expired": "This confirm link has expired. Use /flick again to send.",
  "confirm.expiredTelegram": "This confirm link has expired. To send again, reply to the recipient’s message in the group with /flick.",
  "confirm.mismatch":
    "Your wallet sent a different amount or recipient than this request, so I didn’t announce it in the chat. Check My Flicks: {web}/mine",
  "ann.unposted":
    "Your Flick of {amount} to {name} went through, but I couldn’t post it in the chat. Let them know: they can collect it with /claim.",
  // Discord
  "dc.useInServer": "Use `/flick` in a server channel, so the recipient can see it.",
  "dc.pickUser": "Pick who should receive the GNOT.",
  "dc.mentionUsage": "To send GNOT, write `@Flick @user 5 note` or use `/flick`.",
  "dc.dmClosed": "I couldn’t DM you the confirm link (your DMs are closed). Use `/flick` instead: it shows the link only to you.",
  "dc.cantPost":
    "I can’t post in this channel, so the recipient wouldn’t see your Flick. Use `/flick` in a channel where I can write, or ask an admin to let me post here.",
  "welcome.discord":
    "Hi, I’m Flick. Send GNOT to anyone here with `/flick` (pick a person, an amount and an optional note). You confirm in your own wallet (Adena on a computer); I never hold your keys. They don’t need a wallet yet: the GNOT waits until they claim it. More: `/help`",
  // Telegram
  "tg.dmSent": "I sent you a private message to confirm.",
  "tg.dmNeutral": "I sent you a private message.",
  "tg.startChat": "{mention}, tap Open Flick and press Start to confirm. I can’t message you until you do.",
  "tg.openFlick": "Open Flick",
  "tg.useInGroup": "Use /flick in a group, as a reply to the message of the person you want to send GNOT to.",
  "tg.replyUsage": "Reply to someone’s message with /flick 5 thanks to send them 5 GNOT.",
  "tg.replyNeeded": "Reply to the recipient’s message with /flick 5 thanks.",
  "tg.badTarget":
    "I can’t send GNOT to the author of that message: it was posted by a channel, an anonymous admin, Telegram or a bot. Reply to a message written by a person.",
  "tg.badSender": "You can’t send a Flick as an anonymous admin or a channel. Please write as yourself.",
  "tg.nothingToConfirm": "You have nothing to confirm right now. Use /flick in a group again.",
  "tg.privateOnly": "Let’s do this in private, so your link stays yours.",
  "tg.dmBind": "I sent you a private message with your personal link.",
  "tg.cantDm": "Open a private chat with @{bot} and press Start. I’ll send your link there.",
  "tg.requestDm": "I sent you the payment link in a private message.",
  "tg.requestCantDm": "I can’t message you yet. Tap Open Flick and press Start, then use /request there.",
  "welcome.telegram":
    "Hi, I’m Flick. To send someone GNOT, reply to their message with /flick 5 thanks. You confirm in your own wallet (Adena on a computer); I never hold your keys. They don’t need a wallet yet: the GNOT waits until they claim it. More: /help",
  "help.groupShort": "Reply to someone’s message with /flick 5 thanks to send them GNOT. Full guide in private: tap Open Flick.",
  "tg.commandsOnly": "I only understand commands. Type /help to see them.",
  unknownButton: "Unknown button.",
  // claim / receiving address
  "pending.none": "Nothing is waiting for you right now.",
  "pending.one": "{amount} is waiting for you (1 Flick).",
  "pending.many": "{amount} is waiting for you ({count} Flicks).",
  "claim.unknown": "I can’t find this Flick anymore. Use /claim to see what’s waiting for you.",
  "claim.notYours": "This Flick is for someone else.",
  "claim.deliveringBatch": "Delivery is starting. Check your wallet for the amount that arrives.",
  "claim.delivering":
    "Sending {amount} to your wallet now. It usually arrives within a minute. If it takes longer, check /claim for pending Flicks.",
  "claim.probation":
    "New receiving addresses have a daily limit for safety. Delivery can resume when the limit resets. Check /claim later.",
  "claim.capped":
    "Your receiving address is new, so today’s safety limit is used up. Delivery can resume when the limit resets. Check /claim later.",
  "claim.nothingWaiting": "Nothing is waiting for you right now. Everything sent to you goes to {address}.",
  "claim.busy": "You just checked for Flicks. Please wait 30 seconds before using /claim again.",
  "claim.relayBusy": "Lots of deliveries are going out right now. Your GNOT is safe; try /claim again in a minute.",
  "claim.feeTooLow":
    "Network fees are too high to deliver your Flicks right now. Try /claim again later. After expiry, a Flick may be refunded to the sender.",
  "claim.unfunded":
    "Delivery is paused for a moment on our side. Your GNOT is safe and still waiting for you; try /claim again in a few minutes.",
  "claim.bindIntro":
    "Set a receiving address to get your Flicks: use the button below, then connect Adena or paste a g1… address you already own. No wallet? Get Adena (browser extension, on a computer) at adena.app first.",
  consent:
    "Your {platform} account will be publicly linked to that address on-chain. The button works once, for {minutes} minutes; don’t share it. Flick never asks for your seed phrase or private key.",
  "button.link": "Set my receiving address",
  "button.claim": "Claim",
  "button.rebind": "Change address",
  "link.alreadyBound":
    "Flicks sent to you go to {address}. To switch to another address, use the Change address button and connect the wallet that holds {address}.",
  // announcements
  "ann.sent": "{sender} flicked {amount} to {recipient}",
  "ann.waiting":
    "{recipient}, use the Claim button to collect it (free for you). No wallet yet? I’ll show you how to set one up. Until you claim it, the sender can cancel.",
  "ann.direct": "Delivered to their wallet.",
  "ann.proof": "On-chain record",
  "ann.claimed": "Claimed ✓",
  "ann.cancelled": "Cancelled by the sender.",
  "ann.refunded": "Expired and refunded to the sender.",
  "ann.gone": "No longer waiting.",
  // direct messages
  "dm.received": "{amount} arrived at {address}. Pass it on: `/flick` works in any server with Flick.",
  "dm.receivedTelegram": "{amount} arrived at {address}. Pass it on: reply to a friend’s message with /flick 1.",
  "dm.expiring":
    "A Flick of {amount} for you expires in about {hours} hours. Use /claim to collect it before it goes back to the sender.",
  "dm.expiringOne":
    "A Flick of {amount} for you expires in about 1 hour. Use /claim to collect it before it goes back to the sender.",
  // stats / request / help
  "stats.text":
    "Flick so far: {delivered} delivered in {deliveries} deliveries. Flicks waiting right now: {open}. Chat accounts with a receiving address: {handles}.",
  "stats.link": "See it on-chain: {url}",
  "request.usage": "Write it like /request 5 lunch.",
  "request.noAddress": "You don’t have a receiving address yet. Set one with /link, then try /request again.",
  "request.ready": "Share this link to ask for {amount}. Anyone with Adena can pay it; the GNOT goes to {address}.",
  "request.button": "Open payment link",
  "help.discord": [
    "**Flick** · [Built on Gno.land](https://gno.land/)",
    "Send GNOT to anyone here, even if they have no wallet yet.",
    "",
    "`/flick user amount [note]` — send GNOT to someone. You confirm in your own wallet (Adena on a computer); the bot never holds your keys.",
    "`@Flick @user 5 thanks` — works too.",
    "`/claim` — see and collect Flicks sent to you.",
    "`/link` — set or change your receiving address.",
    "`/request amount [note]` — get a payment link to share.",
    "`/stats` — Flick totals, read from the chain.",
    "",
    "If the recipient has no receiving address yet, the GNOT waits safely in the on-chain contract until they set one. After expiry, unclaimed Flicks can be refunded to the sender.",
  ].join("\n"),
  "help.telegram": [
    "<b>Flick</b> · <a href=\"https://gno.land/\">Built on Gno.land</a>",
    "Send GNOT to anyone in a group, even if they have no wallet yet.",
    "",
    "In a group, reply to someone’s message with <code>/flick 5 thanks</code>. I’ll send you a private link to confirm in your own wallet (Adena on a computer); I never hold your keys.",
    "/claim — see and collect Flicks sent to you.",
    "/link — set or change your receiving address.",
    "/request <code>5 lunch</code> — get a payment link to share.",
    "/stats — Flick totals, read from the chain.",
    "",
    "If the recipient has no receiving address yet, the GNOT waits safely in the on-chain contract until they set one. After expiry, unclaimed Flicks can be refunded to the sender.",
  ].join("\n"),
  "help.web": "No chat needed: send or request GNOT by link at {web}",
  "help.cancel": "Changed your mind? Cancel a waiting Flick at {web}/mine with the wallet you sent from.",
  "help.inviteDiscord": "Add Flick to your server: {url}",
  "help.inviteTelegram": "Add Flick to your group: {url}",
} as const;

export type MsgKey = keyof typeof MESSAGES;

export type Params = Record<string, string | number>;

/** A parameter that is already formatted for the target markup (not escaped). */
export class Raw {
  constructor(readonly value: string) {}
}
export type RenderParams = Record<string, string | number | Raw>;

/**
 * Fills a template. Literal template text goes through `escLit`, parameters
 * through `escParam` (unless wrapped in Raw). Unknown placeholders are kept.
 */
export function render(
  key: MsgKey,
  params: RenderParams = {},
  escParam: (s: string) => string = (s) => s,
  escLit: (s: string) => string = (s) => s,
): string {
  const tpl = MESSAGES[key];
  let out = "";
  let last = 0;
  for (const m of tpl.matchAll(/\{(\w+)\}/g)) {
    out += escLit(tpl.slice(last, m.index));
    const v = params[m[1]!];
    out += v === undefined ? escLit(m[0]) : v instanceof Raw ? v.value : escParam(String(v));
    last = m.index! + m[0].length;
  }
  return out + escLit(tpl.slice(last));
}

/** Plain text. */
export function t(key: MsgKey, params: Params = {}): string {
  return render(key, params);
}
