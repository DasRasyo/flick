# Implementation notes (server)

Additions to `docs/api.md` and implementation decisions.

Additive extensions (nothing in the contract was changed or removed):

1. **Error bodies** are `{error, code}` (contract says `{error}`); `code` is a stable
   machine-readable string (`bad_signature`, `not_found`, `already_bound`, `token_used`,
   `token_expired`, `sender_set`, `rate_limited`, `chain_unavailable`, `busy`,
   `relay_unfunded`, `fee_too_low`, `claim_in_progress`, `claim_rejected`, `claim_pending`,
   `bind_rejected`, `gas_price_high`, `intent_expired`, `not_pending`, ...). Messages never contain raw gnokey/RPC output.
   `claim_rejected` / `bind_rejected` also carry `reason` (claim: `gone`, `bad_signature`,
   `bad_recipient`, `session_key`, `other`; bind: `already_bound`, `attester`, `bad_address`,
   `bad_handle`, `other`) so the web shows its own translated text.
2. **`POST /api/link`** returns `{txHash, delivered, deliveredAmount, remaining, remainingCapped}`
   (`deliveredAmount` in ugnot). The initial count and amount come from the matching `Bound` event. Later batches use committed counts and IDs. A missing return value may be recovered from the receipt’s claimed IDs. A simulation alone cannot confirm a delivery. Concurrent cancellations and refunds do not count as deliveries. When the handle already receives at that very address (a retry
   whose first answer was lost although its `Bind` landed) it answers 200 with
   `alreadyLinked: true`, `txHash: ""`, `delivered: 0` and `remaining` = what still waits. What `Bind` did not pay is delivered with `ClaimPending`
   right away and the reply waits up to `linkDeliveryWaitMs` (8 s) for that: `remaining` =
   the latest confirmed queue count after binding, or `null` if unavailable, `remainingCapped` = true only when delivery stopped on
   the realm's daily cap for new addresses (otherwise check /claim later as delivery continues in
   the background if it took longer, the keeper also retries).
3. **`POST /api/intent/:id/sender`** returns `{ok: true}`; calling it again with the same
   address is idempotent (200), a different address is 409 `sender_set`, a non-pending
   intent is 409 `not_pending`.
4. **`GET /api/intent/:id`**: `expiresAt` is unix seconds (created + `INTENT_TTL_SEC`, 15 min).
   Optional `recipientUsername` / `senderUsername`: the real platform @username (Discord
   `user.username`, Telegram `user.username`) when there is one; display names stay in
   `recipientName` / `senderName`. Names are stored cleaned (`cleanName`: control, bidi and
   invisible formatting characters removed, so a name can't mirror the amount next to it;
   trimmed; display names at most 100 characters, usernames 64).
   `status` may also be `"mismatch"`: the realm recorded the intent but the handle, amount or
   waiting envelope did not match, so it is never announced (announcement rule in api.md).
5. **`/api/rpc`** also accepts `GET /api/rpc?path=vm/qeval&data=<base64>` (api.md mentions
   GET/POST in the chains section).
6. Status codes: 404 unknown/claimed envelope; 409 `claim_rejected` / `bind_rejected` (the
   realm refused: VM panic; friendly message for known panics, generic otherwise; claims
   cached 5 min per (id, to)), `fee_too_low` (gas fee above the relay fee; cached 30 s),
   `claim_in_progress` (one claim per link at a time, taken after the signature check);
   502 Bind broadcast failed; 503 `chain_unavailable` (chain unreachable, gnokey exec /
   transport / timeout / keybase lock; never cached), `busy` (transaction queue full),
   `relay_unfunded` ("The relay is out of gas money for a moment. Your GNOT is safe in the
   Flick; try again later."), `gas_price_high` (chain gas price above
   `MAX_GAS_PRICE_UGNOT_PER_1000`; for claims checked before the relay-fee check, so a spike
   is never reported as `fee_too_low`), `claim_pending` (the ClaimLink broadcast got no clear
   answer — gnokey killed by its timeout, transport timeout/reset — so it may still land:
   clients watch the envelope, never resubmit at once; any other broadcast failure looks the
   envelope up once: still there → `chain_unavailable`, gone → 404 `not_found`). A claim
   answers within 45 s of its arrival, chain reads and queue wait included (`CLAIM_DEADLINE_MS`;
   the web gives up at 60 s): past it `claim_pending` only if the broadcast job had actually
   started (`TxOptions.onStart`) and no clear failure is known yet, else `busy`; a job still
   waiting in the gnokey queue is taken out at once (`TxOptions.signal`, `DeadlineError`; it no
   longer counts against the queue cap), never run late. The
   in-flight lock is held until the work itself ends; 410 expired bind token or `intent_expired`
   (`POST /api/intent/:id/sender` after the intent TTL); 429 rate limit.
7. **`GET /api/health`** also returns `chain` (reachable, probed at most every 10 s), `db`
   (SQLite accepts writes, checked at most every 10 s), `relayerBalance`, `attesterBalance`
   (ugnot, null if unknown), `minGasBalance`, `lowGas` (roles below it or missing from the
   keybase), `balanceUnknown` (roles whose balance can't be read: not reported as low) and
   `gasPriceHigh`; the attester counts only when `BIND_SECRET` is set. `ok:false` + HTTP 503
   when `chain` or `db` is false, `lowGas` or `balanceUnknown` is non-empty, or `gasPriceHigh`.
8. **`/api/rpc`** also forwards `auth/gasprice` (empty data).
9. Bind links are `WEB_URL/link#t=<token>&p=<discord|telegram>` (fragment; the web reads the
   platform from the token's clear-text part and ignores `p`; it still accepts `?t=`). Change
   address: `WEB_URL/link#rebind=<handle>` (the web's Rebind screen, signed by the bound wallet).

Decisions:

- **Each process serializes its gnokey calls.** The local single-process setup can share a keybase. Public deployments use separate keybases for the API and signer.
  The queue is prioritized: attester (Bind) and keybase lookups first, then the
  broadcast of user-facing relayer work whose simulation already ran (so on a slow
  chain a simulated claim is sent instead of waiting behind every later claim's
  simulation until the 45 s deadline; in a slow-chain test at ~2 s per gnokey call,
  claims sent went from 0/30 to 10/30), then new user-facing simulations, then keeper/background work. The send half is not
  counted against the cap: it always follows a simulation that held a slot. Relayer work is refused (`BusyError` → 503
  `busy`) when 20 jobs wait; Bind only when 40 Binds wait. A Bind the realm refuses
  (VM panic) gives the token back at most 3 times; the realm's own address is refused
  before simulating, and a refusal is remembered per (handle, address) for 5 minutes
  (an inactive attester: for every Bind, 1 minute).
- **Realm address**: derived like gno's `DerivePkgCryptoAddr` (sha256("pkgPath:"+path),
  first 20 bytes, bech32 "g"). Verified on gnodev: `bank/balances` of that address equals
  the sum of open envelopes (amount + fee); the integration test checks this every run.
- **ClaimPending batches**: 5 per call; on an out-of-gas simulation 2, then 1. Every
  ClaimPending (bot or keeper) and ClaimLink is simulated, and the relay fees it earns
  (EnvelopeOf of the envelopes the simulation reports as delivered) must cover the gas fee,
  else nothing is broadcast. Storage refunds are ignored. Simulation failures are logged.
- If a transfer has already closed when first checked, the bot reads the height again after the envelope lookup. It checks the newest 20-block window first, then works backwards up to 2,000 blocks. If the budget runs out, the next poll resumes the scan. This cursor is in memory and starts over on restart. A temporary height outage leaves the result undecided.
- `PendingOf` always returns a queue including its count, total and IDs. Missing or inconsistent replies surface as a read failure. A confirmed empty queue has zero count, zero total and an empty list.
- **Announcement fate** comes from chain events, never inferred: while an announced
  envelope is open, its last-scanned height (SQLite `fate_scanned`) moves up to the latest
  block read before the `EnvelopeOf` query; once it is gone, `blockchain` (skip empty
  blocks) + `block_results` from that height find this realm's `Claimed` / `Cancelled` /
  `Refunded` event with `id=<envelope id>` (successful txs only). Work per pass is bounded
  (≤ 300 RPC calls, 200 open fates per pass with a rotating cursor; progress is saved). If
  the node answers with a JSON-RPC error (route missing, pruned) or no event shows up in a
  second pass, the fate is "gone" and the message says "No longer waiting." Each fate is stored once and the message is edited at most 3 times.
  Verified on gnodev v1.8.0 (create + Cancel as alice; Bind delivering → Claimed).
- **Expiry nudges / "you received" DMs** go only to users the bot can reach (Telegram:
  started the bot; Discord: DMs open). One nudge per announced envelope (< 24 h left).
- Replies, announcements and private messages use English. User notes retain their original language.
- **Late sends**: an intent with a registered sender is still checked every minute for 24 h
  after its 15-minute TTL (the realm keeps intents ≥ 1 day); a late send is then announced.
- Broadcast uses `-simulate test` after our own `-simulate only` dry run: gnokey re-simulates
  with the final gas-wanted and refuses to broadcast if state changed in between.
- Gas price = max(`GAS_PRICE`, chain `auth/gasprice`), cached 60 s. The chain endpoint exists
  in v1.8.0 (`{"gas":"1000","price":"1ugnot"}` on gnodev). Above
  `MAX_GAS_PRICE_UGNOT_PER_1000` (default 15) nothing is broadcast (warning logged, health
  503 with `gasPriceHigh`).
- `/request` links write the amount like the web's `formatGnotInput` ("1.1250" for 1.125),
  checked both by the server unit tests and by `scripts/test-requests.mjs` against the actual web parser.
- Bot amounts use a decimal point without grouping.
- Keeper prefers delivery over refund: an expired envelope whose handle is bound is delivered
  with `ClaimPending`. `ClaimPending` refused by the daily bind cap counts as "capped"
  (retried on every pass until delivered), not as an error — except EXPIRED envelopes of that
  handle: when delivery is capped or unprofitable they are refunded (`Refund`) so they never
  wait forever. Profitability = reward (relay fees) ≥ fee for simulated gas × 1.05 at the
  chain gas price (not the 1.15 broadcast multiplier); storage deposits are refunds here.
- **Relay fee margin**: broadcast gas-wanted = simulated × `GAS_MULTIPLIER` (default 1.15,
  min 1.05), fee = ceil(gas-wanted × price). For relayed calls (ClaimLink, ClaimPending,
  Refund) the fee is capped at the relay fee(s) earned: if it would exceed them, gas-wanted =
  floor(fees / price) as long as that is ≥ simulated × 1.05, else nothing is broadcast
  (`FeeCapError` → `fee_too_low`). Bind (attester) is not capped.
- Chat amounts: "/flick 1 000 thanks", "<@bot> <@22> 1 000 thanks" and "/request 2 500 rent"
  are refused as ambiguous: a whole number followed by a note starting with exactly three
  digits is put back together ("1 000") before parsing (`rejoinGroupedAmount`).
- Intents can only be confirmed once the confirm page registered the sender address; until
  then the bot keeps waiting (and expires the intent after 15 minutes by default).
  Telegram's `/start flick` shows up to five open intents with the time left on each original deadline.
  The running bot remembers up to 10,000 message references across intents. It updates all retained copies
  of a confirmation in order, so a late success can replace an earlier expiry even if the first edit was slow.
- Telegram deep links are `t.me/<bot>?start=<payload>` with `flick` (confirm: no intent id in
  the public group message; `/start flick` lists the sender's own open intents only and deletes
  the group's "start a private chat" prompts), `claim`, `link`, `request` or `help`. In groups,
  `/claim` and `/link` answer with an "Open Flick" button to the private chat; `/flick` and
  `/request` DM the user and only react to the command with ✍ (text if reactions are off).
  Non-command text in the private chat gets one "Type /help" pointer per user per minute.
- Each sender may have at most 5 unconfirmed sends open at a time (`MAX_OPEN_INTENTS_PER_SENDER`;
  more → "You already have 5 sends waiting for your confirmation…").
- Welcome: one intro when the bot is added to a Telegram group (`my_chat_member`) or a Discord
  server (its system channel, only if the bot may post there and joined in the last 10 min).
- Discord mention form needs no privileged intent (Discord delivers the content of messages
  that mention the bot). The bot reacts with an envelope emoji when it DMed the link.
- Telegram `/flick` replies to `sender_chat` posts, automatic forwards, bots and the
  service accounts 777000 / 136817688 / 1087968824 are refused (they are not people).
- For `1,000` or `1.000`, chat prompts offer the exact decimal and whole-number interpretations. A selection is tied to the sender and platform and consumed before revalidating the command. Telegram uses an opaque `amount_` start payload if the bot cannot DM the sender. Spaces and multiple separators still require correction. `0,500`, `1.5` and `1,5` need no choice.
- Memos follow the realm's rules exactly: ≤ 140 bytes, valid UTF-8, no C0/C1 controls,
  U+200B/C/E/F, U+202A-E, U+2066-9, U+FEFF (U+200D is allowed). Line breaks and tabs are
  turned into spaces; anything else forbidden is refused with a friendly message.
- Bind tokens are released (usable again) when the Bind simulation or broadcast fails for a
  transient reason (and after a realm refusal at most 3 times), so a user can retry with the
  same link; they are consumed on success.
- Intents and nonces are purged after 35 days / after expiry.
