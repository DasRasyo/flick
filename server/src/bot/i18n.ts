// English bot messages. Escape user content for the destination platform.
const telegramAccess = "No admin rights needed. Telegram sends me group messages so I can identify who you reply to. I ignore unrelated messages and don’t store them.";

export const MESSAGES = {
  // createIntent errors
  "err.botRecipient": "Bots can’t receive GNOT. Pick a person.",
  "err.self": "Choose someone else. You can’t send GNOT to yourself.",
  "err.badRecipient": "That user can’t receive GNOT here.",
  "err.tooMany": "Too many requests. Try again in a minute.",
  "err.tooManyOpen": "You already have {max} sends waiting for your confirmation. Confirm them or let them expire first.",
  "err.memoTooLong": "Shorten your note to about {max} characters. Emoji can take up more space.",
  "err.memoChars": "The note contains invisible or control characters. Please use plain text.",
  "err.chainDown": "I can’t reach Gno.land right now. Please try again shortly.",
  "err.paused": "New payments are paused. Use /claim to see what’s waiting for you.",
  "err.notConfigured": "Setting a receiving address isn’t available right now. Please try again later.",
  "err.accountUnsupported": "This account can’t use Flick.",
  "err.generic": "I couldn’t complete that request. Check the status before trying again.",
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
  "confirm.prompt": "Send {amount} to {name}?\n\nConfirm in your wallet within {timeLeft}.",
  "confirm.promptNote": "Send {amount} to {name}?\n“{note}”\n\nConfirm in your wallet within {timeLeft}.",
  "confirm.adenaTelegram": "Open this chat in Telegram Desktop or at web.telegram.org on a computer with Adena. Get the extension at adena.app.",
  "confirm.adenaDiscord": "Use Adena on a computer. On mobile? Run `/flick` again from Discord on your computer. Get Adena at adena.app.",
  "confirm.button": "Confirm in wallet",
  "confirm.done": "✓ Sent {amount} to {name}.",
  "confirm.expired": "This confirmation expired. Check your wallet before starting another /flick.",
  "confirm.expiredTelegram": "This confirmation expired. Check your wallet first. To try again, reply to the recipient’s message with /flick.",
  "confirm.mismatch":
    "The amount or recipient in your wallet transaction differs from this request. Flick skipped the chat announcement. Check your payment before trying again at {web}/mine",
  "ann.unposted":
    "You sent {amount} to {name}. I couldn’t post in the chat. Ask the recipient to use /claim.",
  // Discord
  "dc.useInServer": "Use `/flick` in a server channel, so the recipient can see it.",
  "dc.pickUser": "Pick who should receive the GNOT.",
  "dc.mentionUsage": "To send GNOT, write `@Flick @user 5 note` or use `/flick`.",
  "dc.dmClosed": "I couldn’t send you a private message. Try `/flick` in this channel. Only you will see the confirmation link.",
  "dc.cantPost":
    "I can’t post in this channel, so the recipient wouldn’t see your Flick. Use `/flick` in a channel where I can write, or ask an admin to let me post here.",
  "welcome.discord": [
    "✉️ **Hey, I’m Flick!**",
    "Turn conversations into payments.",
    "",
    "Tip a creator, reward a contributor, or say thank you with GNOT.",
    "",
    "Type `/flick`, choose a friend and enter the amount in GNOT. Add a note if you like, then confirm in your own wallet with Adena on a computer.",
    "",
    "**Your friend doesn’t even need a wallet yet.**",
    "I never hold your keys. Choose Get Started or type `/help` for a private guide.",
  ].join("\n"),
  "welcome.guide": "Get Started",
  "welcome.web": "Explore Flick",
  // Telegram
  "tg.dmSent": "I sent you a private message to confirm.",
  "tg.dmNeutral": "I sent you a private message.",
  "tg.startChat": "{mention}, tap Open Flick, then Start. I’ll send the confirmation link privately.",
  "tg.openFlick": "Open Flick",
  "tg.useInGroup": "To send GNOT in a group, reply to a friend’s message with /flick followed by the amount.",
  "tg.replyUsage": "Add the amount in GNOT after /flick. You can include a note after the amount.",
  "tg.duplicate": "This message already has a payment request. Check your chat with Flick.",
  "tg.replyNeeded": [
    "I couldn’t identify the recipient. No payment was started.",
    "",
    "Select Reply on a new message from them in this group. Type <code>/flick</code> followed by the amount in GNOT.",
    "",
    "Still stuck? Ask them to send <code>{command}</code> in the group. Reply to their command and skip my response. A group admin can check my message access in the member list.",
  ].join("\n"),
  "tg.badTarget": "Reply to a person’s message. I can’t send GNOT to bots, channels or anonymous admins.",
  "tg.badSender": "You can’t send a Flick as an anonymous admin or a channel. Please write as yourself.",
  "tg.nothingToConfirm": "You have nothing to confirm right now. Use /flick in a group again.",
  "tg.privateOnly": "Let’s do this in private, so your link stays yours.",
  "tg.dmBind": "I sent you a private message with your personal link.",
  "tg.waiting": [
    "{recipient}, tap Claim to collect your GNOT for free.",
    "",
    "Can’t see the button? <a href=\"{claimUrl}\">Claim your GNOT here</a> or send <code>/claim</code> to @{bot} in a private chat.",
    "",
    "The sender can cancel until you claim.",
  ].join("\n"),
  "tg.cantDm": "Open @{bot} in a private chat and press Start to get your link.",
  "tg.requestDm": "I sent you the payment link in a private message.",
  "tg.requestCantDm": "I can’t message you yet. Tap Open Flick and press Start, then use /request there.",
  "welcome.telegram": [
    "✉️ <b>Hey, I’m Flick!</b>",
    "Send GNOT to someone in this group. <b>Your friend doesn’t even need a wallet yet.</b>",
    "",
    "1. Select Reply on a new message from your friend.",
    "2. Type <code>/flick</code> followed by the amount in GNOT. Add a note if you like.",
    "3. Check the recipient and amount in my private message. Confirm in Adena on a computer. I never hold your keys.",
    "",
    "🔒 " + telegramAccess,
    "",
    "Tap Get Started for the private guide.",
  ].join("\n"),
  "help.group": [
    "<b>Try Flick in this group</b>",
    "Reply to a new message from a friend with <code>/flick 5</code> to send 5 GNOT. Replace 5 with your chosen amount.",
    "Open my private message to review the payment. Only your wallet can approve it.",
    "",
    telegramAccess,
    "",
    "Try /stats without a wallet, or tap Get Started for the private guide.",
  ].join("\n"),
  "tg.commandsOnly": "Try /help for a quick guide to sending and receiving GNOT.",
  unknownButton: "This button is no longer available. Try /help.",
  // claim / receiving address
  "pending.none": "Nothing is waiting for you right now.",
  "pending.one": "{amount} is waiting for you (1 Flick).",
  "pending.many": "{amount} is waiting for you ({count} Flicks).",
  "claim.unknown": "I can’t find this Flick anymore. Use /claim to see what’s waiting for you.",
  "claim.notYours": "This Flick is for someone else.",
  "claim.deliveringBatch": "Delivery has started. Check your wallet for incoming GNOT and use /claim to see what’s still waiting.",
  "claim.delivering": "Sending {amount} to your wallet. Check your balance in a minute. Use /claim to see what’s still waiting.",
  "claim.probation":
    "New receiving addresses have a daily limit for safety. Delivery can resume when the limit resets. Check /claim later.",
  "claim.capped":
    "Your receiving address is new, so today’s safety limit is used up. Delivery can resume when the limit resets. Check /claim later.",
  "claim.nothingWaiting": "You’re all caught up. New Flicks go to {address}.",
  "claim.busy": "You just checked for Flicks. Please wait 30 seconds before using /claim again.",
  "claim.relayBusy": "I’m processing other payments. Try /claim again in a minute.",
  "claim.feeTooLow":
    "Network fees are too high to deliver your Flicks right now. Try /claim again later. After expiry, a Flick may be refunded to the sender.",
  "claim.unfunded": "Flick has paused deliveries. Your payment is still waiting. Try /claim again in a few minutes.",
  "claim.bindIntro":
    "Set a receiving address to get your Flicks. Tap the button below, then connect Adena or paste a g1… address you own.\n\nNo wallet yet? Install the Adena browser extension on a computer at adena.app.",
  consent:
    "Your {platform} account will be publicly linked to that address on-chain.\n\nThis link works once and expires in {minutes} minutes. Keep it private. Flick never asks for your seed phrase or private key.",
  "button.link": "Set my receiving address",
  "button.claim": "Claim",
  "button.rebind": "Change address",
  "link.alreadyBound":
    "Your Flicks go to {address}.\n\nTo change it, select Change address and connect your current wallet.",
  // announcements
  "ann.sent": "✉️ {sender} sent {amount} to {recipient}",
  "ann.waiting":
    "{recipient}, tap Claim to collect your GNOT for free. Need a wallet? I’ll help you get started.\nThe sender can cancel until you claim.",
  "ann.direct": "✓ Delivered directly to the recipient’s wallet.",
  "ann.proof": "View on-chain record",
  "ann.claimed": "✓ Claimed",
  "ann.cancelled": "Cancelled by the sender.",
  "ann.refunded": "Expired and refunded to the sender.",
  "ann.gone": "No longer waiting.",
  // direct messages
  "dm.received": "✓ {amount} arrived at {address}.\n\nWant to pass it on? Use `/flick` in a server with Flick.",
  "dm.receivedTelegram": "✓ {amount} arrived at {address}.\n\nWant to pass it on? Reply to a friend in a group with /flick followed by the amount in GNOT.",
  "dm.expiring":
    "{amount} is waiting for you. Use /claim within about {hours} hours. After that, the sender can get a refund.",
  "dm.expiringOne":
    "{amount} is waiting for you. Use /claim within about 1 hour. After that, the sender can get a refund.",
  // stats / request / help
  "stats.text":
    "Flick on Gno.land\n\n{delivered} delivered\nPayments delivered · {deliveries}\nWaiting to be claimed · {open}\nLinked chat accounts · {handles}",
  "stats.link": "View on-chain activity at {url}",
  "request.usage": "To request 5 GNOT for lunch, send /request 5 lunch.",
  "request.noAddress": "You don’t have a receiving address yet. Set one with /link, then try /request again.",
  "request.ready": "Your request for {amount} is ready.\n\nShare the link to get paid. Once the payer confirms in Adena, the GNOT goes to {address}.",
  "request.button": "Open payment link",
  "help.discord": [
    "**Flick** · [Built on Gno.land](https://gno.land/)",
    "Try `/stats` to see live activity. No wallet needed.",
    "",
    "**Send a payment**",
    "In a server, type `/flick` and select Flick’s command. Choose a friend, enter the amount in GNOT and add an optional note.",
    "You can also mention Flick and a friend. Try `@Flick @user 5 Thanks!` and check your DMs for the link.",
    "Review the amount and fees, then confirm in Adena on a computer. I never hold your keys.",
    "",
    "**Receive or request GNOT**",
    "`/claim` — see and collect Flicks sent to you.",
    "`/link` — set or change your receiving address.",
    "`/request amount [note]` — create a payment link. Set your address with `/link` first.",
  ].join("\n"),
  "help.telegram": [
    "<b>Flick</b> · <a href=\"https://gno.land/\">Built on Gno.land</a>",
    "Try /stats to see live activity. No wallet needed.",
    "",
    "<b>Send a payment</b>",
    "Reply to a new message from a friend in a group with <code>/flick</code> followed by the amount in GNOT and an optional note.",
    "For example, <code>/flick 5</code> or <code>/flick 12.5 Thanks!</code>.",
    "Open my private message. If prompted, tap Open Flick, then Start. Review the amount and fees before confirming in Adena on a computer. I never hold your keys.",
    "",
    "<b>Receive or request GNOT</b>",
    "/claim — see and collect Flicks sent to you.",
    "/link — set or change your receiving address.",
    "<code>/request 5 lunch</code> — create a payment link. Set your address with /link first.",
  ].join("\n"),
  "help.telegramFallback": "No reply in a group with other bots? Try <code>/flick@{bot} 5</code>.",
  "help.waiting": "No wallet yet? Your payment can wait on-chain. Get Adena at adena.app on a computer, then use /claim before the payment expires. The sender can cancel an unclaimed payment or get a refund after expiry.",
  "help.web": "Send GNOT by private link or request a payment at {web}",
  "help.cancel": "Cancel a waiting payment at {web}/mine with the wallet you sent from.",
  "dc.helpWeb": "Use **Explore Flick** to send a private link or request a payment. To cancel a waiting payment, open **My Flicks** with the wallet you sent from.",
  "dc.mine": "My Flicks",
  "dc.invite": "Add to Server",
  "dc.activity": "View on-chain activity",
  "help.inviteTelegram": telegramAccess + "\nAdd Flick to your group at {url}",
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
