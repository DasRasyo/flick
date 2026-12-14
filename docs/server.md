# Flick server

Source: `server/` (Node 22, TypeScript, Fastify, better-sqlite3, discord.js, grammY).
Setup and env: `server/README.md`, `server/.env.example`. Deviations: `server/NOTES.md`.

## Modules

| Path | Role |
| --- | --- |
| `src/chain/rpc.ts` | JSON-RPC client with [live provider rotation](operations.md#switching-rpc-providers-on-the-server) and read-only receipt recovery |
| `src/chain/qeval.ts` | parse `("<go string>" string)` results, Go unquoting, safe expression args |
| `src/chain/realm.ts` | typed realm reads (`EnvelopeOf`, `IntentStatus(sender,id)`, `BindingOf`, ...) |
| `src/chain/gnokey.ts` | transactions via gnokey: simulate → broadcast (gas × `GAS_MULTIPLIER` 1.15, ceil fee, capped at the relay fee(s) earned but never below simulated × 1.05), one prioritized bounded queue |
| `src/chain/address.ts` | realm address derivation (gno `DerivePkgCryptoAddr`) |
| `src/chain/events.ts` | tm2 `status` / `blockchain` / `block_results` reader: the realm's Claimed/Cancelled/Refunded events for announcement fates |
| `src/util/queue.ts` | priority queue: attester > relayer sends that already simulated > relayer simulations > background; `BusyError` at 20 waiting |
| `src/relayer.ts` | `/relay/claim` validation + local ed25519 check + fee check + `ClaimLink`; DoS guards; logs `claim tx failed` (gnokey error line, ≤300 chars) for failures other than realm refusals |
| `src/delivery.ts` | `ClaimPending` with batch backoff (5 → 2 → 1 on out-of-gas) and fee-vs-gas check |
| `src/keeper.ts` | periodic `Refund` / `ClaimPending` (expired envelopes of a bound handle are refunded when delivery is capped or unprofitable), low-gas warnings |
| `src/health.ts` | cached key addresses and gas balances for `/api/health` and the keeper; startup checks (gnokey binary executable; in the background after listening: node chain id = `CHAIN_ID`, each needed key is in the keybase and signs a `-simulate only` dry run, so a wrong `CHAIN_ID` or `GNOKEY_PASSWORD` stops the server; inconclusive checks retried every 30 s) |
| `src/bot/core.ts` | intents, polling, announcements (+ fate edits), claim buttons, bind links, `/api/link`, DMs, `/request`, `/stats` |
| `src/bot/i18n.ts` | English bot messages with platform-specific escaping |
| `src/bot/store.ts` | SQLite: intents (+ announcement message ids and fates), used bind-token nonces |
| `src/discord/*`, `src/telegram/*` | adapters; `handlers.ts` hold the testable logic |
| `src/http/app.ts` | routes, CORS, helmet, rate limits, RPC proxy |

## Flows

**Link claim.** Web signs `flick-claim:<chainId>:<realm>:<id>:<pubKeyHex>:<to>` with the link
key → `POST /relay/claim {id,to,sig}` → server reads `EnvelopeOf(id)`, requires
`kind=="link"`, verifies the signature against the stored key → `ClaimLink` (relayer key).

**Bot send.** `/flick @bob 5` → intent (random 16-byte id; at most 5 unconfirmed per sender)
→ confirm link `WEB_URL/confirm#i=<id>` (ephemeral on Discord, DM for the Discord mention form
and on Telegram, where the group command only gets a ✍ reaction, or an "Open Flick" deep link
when the bot can't DM the sender yet) → web `GET /api/intent/:id`, connects Adena,
`POST /api/intent/:id/sender {address}`, signs `SendToHandle(handle, minFee, 0, id, memo)`
→ bot polls `IntentStatus(sender, id)` every 5 s (15 min max) → checks handle, amount, and
that a waiting envelope matches or was verifiably claimed → announces the sender, amount,
recipient and optional note. A pending payment includes a Claim button and a reminder that
the sender can cancel before collection. A direct payment shows a delivery confirmation.
Both include an on-chain record when available (`GNOWEB_URL/r/…/flick:e/<id>` or the realm page).
A send that lands after the 15-minute TTL is still announced for 24 h.

**Announcement follow-up.** Every minute the bot checks a page of announced waiting
envelopes (up to 200, a rotating cursor so every one is reached; one failing query skips
only that envelope). While an envelope is open its "scan height" moves up to the latest
block (no settling event can exist below it). Once it is gone, the bot reads the blocks
after that height (`blockchain` to skip empty blocks, then `block_results`, at most 300 RPC
calls per pass, continued next pass) for this realm's `Claimed` / `Cancelled` / `Refunded`
event with `id=<envelope id>` and records that fate once. Nothing is guessed: if the node
can't serve the blocks (JSON-RPC error) or no event shows up after a second pass, the
message says neutrally "No longer waiting." The message is edited
(Discord message edit, Telegram `editMessageText`, Claim button removed). Recipients the
bot can reach get one reminder DM when a Flick expires within 24 hours. A delivery DM
shows the amount, shortened wallet address and how to send a new payment.

**Claim / receiving address.** Claim button (recipient only) or `/claim` → if bound:
simulate `ClaimPending` (fee check) and report the amount only when the candidate payouts give a unique sum. Mixed batches can use a neutral update. The bot gives the
daily-limit line for new receiving addresses (the keeper retries on later passes). A full
relay queue asks the user to retry in a minute. Repeating a check within 30 seconds
shows a cooldown message without promising a payout. An unbound account gets
a single-use 10-minute link `WEB_URL/link#t=<token>&p=<discord|telegram>` (token in the
fragment; the page reads the platform from the token itself, `p` is unused) → web
`POST /api/link {token,address,proof?,code?}` → `Bind(handle,address)` (attester key) → reports how many
envelopes were delivered using the matching `Bound` receipt. The signer returns the count and amount from that event. A smaller pending total alone cannot prove delivery. The relay attempts further payouts with
`ClaimPending` in the background; a retry for the address the handle already receives at
answers 200 `alreadyLinked: true`. A bind token comes back after transient failures, and after
a realm refusal at most 3 times. `/link` when already bound replies with the current
address and `WEB_URL/link#rebind=<handle>` (Rebind, signed by that wallet).

**Delivery receipts.** The relay checks the fees of all candidate envelopes and rechecks their IDs when the queued call starts. It skips a batch if the list changed or an envelope was unreadable. It matches each committed `Claimed` ID to its amount. After a lost reply, it checks up to five recent blocks with transactions within the last 20 heights for matching events from this relay. A missing event can mean a missed notification. A cancellation or refund alone never confirms a delivery.

**Amount choices.** Discord and Telegram ask for a choice when a single period or comma could be a decimal or thousands separator. Only valid options have buttons. The bot stores the original command in memory and accepts one selection from the same platform and user before the configured intent timeout. It then reruns the normal command checks. No wallet confirmation or payment link is created before the choice. If Telegram cannot send the prompt privately, the choices open a private chat. Restarting the bot clears unresolved prompts.

**Request / stats.** `/request <amount> [note]` replies privately with
`WEB_URL/pay?to=<receiving address>&amount=<GNOT>&ref=<12 random chars>&note=…` (text names the
address in short form; Telegram shows the link only as a button, Discord also as a line; the amount
written like the web's `formatGnotInput`: exactly three decimals get a fourth zero, "1.1250",
so the /pay page never reads it as a thousands grouping; tested against the web’s
`parsePayParams` with `scripts/test-requests.mjs`), or explains
how to set a receiving address first. `/stats` shows the realm's `Stats()` and the gnoweb
link.

**Groups and deep links.** The bot introduces itself when added to a Telegram group
or a Discord server with a writable system channel. Telegram group `/help` gives a short example.
The intro asks the sender to choose an amount. The [Telegram setup](../server/README.md#telegram) allows the bot to receive group messages without admin rights. The welcome message and help explain this access. Flick uses the reply author to identify the recipient and discards unrelated chat. If the author is unavailable, the sender can retry with a fresh message or the recipient’s own `/stats` command. Group help gives a worked example. The private guide also offers
`/flick@FlickBot 5` with the actual bot username for groups with multiple bots.
Get Started opens the private guide through `t.me/<bot>?start=help` on Telegram. On Discord, Get Started and `/help` both show the guide only to the person requesting it. Both platforms show
Explore Flick when `WEB_URL` uses HTTPS. Private help covers commands, payment links,
cancellation and optional invitations.

Discord shows Explore Flick, My Flicks and the optional Add to Server button in the
private guide. The activity button in `/stats` opens the on-chain record when available.
Flick requests deletion of the private guide after two minutes and of `/stats` and
simple notices after one minute. A sender's private `/flick` confirmation stays available
while the payment is pending. The one-minute timer starts when the bot displays success.
The bot preserves amount choices, payment and address links, mismatch and expiry warnings,
DMs and channel announcements. These timers run in memory. An API restart or the end of
[Discord's 15-minute interaction window](https://docs.discord.com/developers/interactions/receiving-and-responding)
can prevent cleanup. You can always select Dismiss message on an ephemeral response.

In Telegram groups, `/claim` and `/link` open the private chat. The bot sends confirmation
and request links privately and acknowledges the command with a reaction or a short reply.
If the user needs to start the bot first, Open Flick leads to the private chat. Free text
there prompts the user to try `/help` at most once per minute. A sender’s confirmation
prompt changes after sending, expiry or a mismatch. A mismatch points to `WEB_URL/mine`.

**Operator notifications.** Only the account configured in `BIND_ALERT_TO` receives
linking alerts. Each includes the network, UTC time and a suggested next step.
An unavailable balance is shown as unknown. The API distinguishes a failed signer status
request from a response reporting that the wallet or its balance could not be verified.
Extra verification notices are independent of linking pauses.

**Language.** All commands, announcements and private replies use English. Notes retain their original text. For amount formatting, see [decision 24](decisions.md).

**Relayer hardening.** `to` = realm address refused locally; a refusal by the realm itself
(gnokey output contains "VM panic") is 409 `claim_rejected`, cached per (id, to) for 5
minutes, with a friendly message for known panics (generic otherwise; raw gnokey/RPC text is
never shown); exec, transport, timeout and keybase-lock failures are 503
`chain_unavailable` and never cached; a broadcast that failed without a realm refusal (it may
still land) is 503 `claim_pending` (clients re-check, never resubmit); the relay fee must cover simulated gas × 1.05 at the chain gas price (409 `fee_too_low`,
cached 30 s); the broadcast uses gas-wanted = simulated × 1.15, lowered to what the relay
fee pays for (never below simulated × 1.05) so the attached fee never exceeds the relay fee; one claim per link in flight (409), taken only after the envelope was read
and the signature verified; relayer work gets 503 `busy` when 20 gnokey jobs wait (Bind
always has priority); insufficient funds → 503 `relay_unfunded`; chain gas price above
`MAX_GAS_PRICE_UGNOT_PER_1000` (default 15 ugnot per 1,000 gas) → nothing is broadcast, 503 `gas_price_high` (checked before the
relay-fee check). The default limit for `POST /api/link` is 10 requests per minute per client IP, accounting for `TRUST_PROXY_HOPS` proxies. The bot separately issues at most 10 linking URLs per minute per social account. These checks limit requests. The contract counts successful new bindings per attester across both platforms.

## Realm changes the server follows (after internal security reviews)

- `IntentStatus(sender, intentID)`: intents are per sender; the server only looks up the
  sender address registered by the confirm page.
- `Bind` no longer panics on the daily cap; `ClaimPending` panics "daily bind cap reached (per-binding or overall limit…)"
  when nothing fits: the keeper retries on its next pass. Bindings younger than 7 days are on
  probation (`BindingOf(...).probation`); the bot tells the user when that may delay delivery.

## Account linking controls

See the [signer and operating guide](operations.md) for the public API, verification frame, step-up checks, budget alerts and role separation. Local development can run without external providers.
