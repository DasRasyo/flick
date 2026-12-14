# Flick interface contract

Binding contract between the realm, the web app (`web/`) and the server (`server/`).
All amounts are integers in **ugnot** (1 GNOT = 1,000,000 ugnot).

## Chains (config, never hard-coded in logic)

| Name | chainId | RPC | gnoweb |
| --- | --- | --- | --- |
| local (gnodev) | `dev` | `http://127.0.0.1:26657` | `http://127.0.0.1:8888` |
| Onyx testnet | `onyx-1` | `https://rpc.latest.testnets.gno.land:443` | `https://onyx.testnets.gno.land` |
| Mainnet | `gnoland-1` | `https://rpc.gno.land:443` | `https://gno.land` |

Realm path: `gno.land/r/<DEPLOYER>/flick`, where `<DEPLOYER>` is the deployer's g1 address (local: `gno.land/r/test/flick` or whatever gnodev loads).
The Onyx web example uses the [server RPC pool](operations.md#switching-rpc-providers-on-the-server) for reads and receipt checks. Direct browser reads require a provider that supports CORS.

## Realm: transactions (MsgCall, all args are strings on the wire)

| Function | Args | Coins attached (`send`) | Who |
| --- | --- | --- | --- |
| `CreateLink` | `pubKeyHex, relayFee, expiryHours, memo` | amount + relayFee | sender (Adena); the web app uses relayFee = max(`minFee`, 1.5 × the estimated ClaimLink gas cost (12.5M gas) at the current chain gas price, rounded up), at most 1 GNOT, so links stay relayable while gas is high |
| `ClaimLink` | `id, to, sigHex` | none | anyone (relayer) |
| `SendToHandle` | `handle, relayFee, expiryHours, intentID, memo` | amount + relayFee (fee returned on direct delivery) | sender (Adena) |
| `Bind` | `handle, addr` | none | attester (bot key); pays at most 5 waiting envelopes, the rest via `ClaimPending` |
| `ClaimPending` | `handle, max` (1-20) | none | anyone |
| `Rebind` | `handle, newAddr` | none | currently bound address |
| `Cancel` | `id` | none | envelope sender |
| `Refund` | `id` | none | anyone, after expiry |
| `Pay` | `to, ref` | amount | payer (open amount) |
| `PayIfUnchanged` | `to, ref, expectedTotal` | amount | payer (fixed amount). The previous total in ugnot must match `PayStatus`. Use 0 for a new reference. |
| admin: `SetPaused(bool)`, `AddAttester(addr)` (active immediately during the first 3 days after deploy, otherwise after 2 days), `RemoveAttester(addr)`, `RevokeBinding(handle)` (only bindings < 7 days old made by a removed attester), `TransferAdmin(addr)` + `AcceptAdmin()` by the new admin, `SetAppURL(url)`, `SetLimit(name, value)` (names: `max_amount`, `min_amount`, `min_fee`, `default_expiry_hours`, `max_expiry_hours`, `max_pending_per_handle`, `bind_daily_cap`, `binding_daily_cap`, `binds_per_day`) | | none | admin (never from a session key) |

- `expiryHours` `0` = default (7 days). Max 720.
- `relayFee`: at least `Config().minFee` (0.03 GNOT by default), at most 1 GNOT. `SendToHandle` (the /confirm page) **always attaches `minFee`**; `CreateLink` from the web attaches more while the gas price is high (see the table above). The `SendToHandle` fee is refunded when the handle is bound and the GNOT is delivered directly. During the first 7 days, new sends are delivered directly up to the binding’s own daily cap (`bindingDailyCap`, 1,000 GNOT). An over-limit send waits in full if the pending limits allow it and requires the fee. During the first 2 days, amounts already waiting at binding time count toward the separate global `bindDailyCap` (1,000 GNOT / 24 h). They then share the binding’s own limit until day 7.
- `handle` = `discord:<numeric user id>` | `telegram:<numeric user id>` | `x:<numeric id>` (reserved for a future X adapter, not built yet); no leading zero.
- `intentID` = 32 lowercase hex chars, or empty string. Unique **per sender** (intents are stored under sender+id, so nobody can squat someone else's intent).
- `memo` ≤ 140 bytes UTF-8, no control, invisible or bidi characters (U+200D allowed).
- `ref` = 1-64 chars of `[A-Za-z0-9_-]`. Both payment calls require at least `Config().minAmount` (0.1 GNOT). Pay records untouched for 90 days and intents older than 1 day may be pruned (then `PayStatus`/`IntentStatus` return "").
- Amount per envelope (attached − relayFee): `Config().minAmount`–`maxAmount` (0.1–500 GNOT by default, hard cap 5,000). Per handle at most 100 envelopes and `Config().maxPendingPerHandle` (500 GNOT, hard cap 5,000) may wait; per sender at most 100 open envelopes. Defaults: `bindDailyCap` 1,000 GNOT / 24 h (hard cap 10,000), `bindingDailyCap` 1,000 GNOT / 24 h (hard cap 10,000), `bindsPerDay` 500 per attester per fixed 24-hour window (hard cap 2,000), `minFee` 0.03 GNOT (hard cap 1), max expiry 720 h.
- `pubKeyHex` = 64 lowercase hex chars (raw ed25519 public key).
- `sigHex` = 128 lowercase hex chars (raw ed25519 signature).

### Claim message (signed by the link key, ed25519)

```
flick-claim:<chainId>:<realmPath>:<envelopeId>:<pubKeyHex>:<toBech32>
```

The realm also exposes `ClaimMessage(id, pubKeyHex, to)` to fetch the exact string.

## Realm: queries (`vm/qeval`, return a JSON string; "" = not found)

Expression examples (`data` = `<realmPath>.<expr>`): `EnvelopeOf(42)`,
`EnvelopesBy("g1…")`, `IntentStatus("g1sender…", "0123…")`, `AddressOf("discord:123")`, `BindingOf("discord:123")`, `Attesters()`, `PendingOf("discord:123")`,
`PayStatus("g1…", "ref")`, `IsAttester("g1…")`, `Config()`, `Stats()`, `OpenEnvelopes(0, 50)`, `ClaimMessage(42, "ab…", "g1…")`.

qeval result format is `("<escaped json>" string)` — strip the Gno wrapper and unquote the Go string literal.

- Envelope: `{"id","kind":"link"|"handle","sender","amount","fee","created","expires","expired","key","memo"}` (times = unix seconds; `key` = pubKeyHex or handle)
- Intent: `{"sender","handle","amount","envelope","direct","at"}` (`envelope` 0 when delivered directly)
- PendingOf: `{"count","total","ids":[…]}`
- BindingOf: `{"address","boundAt","attester","probation"}`
- Attesters: `[{"address","activeAt"}]`
- PayStatus: `{"total","count","lastPayer","lastAt"}`
- Config: `{"admin","pendingAdmin","deployedAt","paused","pkgPath","appURL","maxAmount","minAmount","minFee","defaultExpiryHours","maxExpiryHours","maxPendingPerHandle","maxPendingCount","bindDailyCap","bindingDailyCap","bindsPerDay","bindWindowUsed"}`
- Stats: `{"envelopes","open","delivered","deliveries","senders","handles"}`
- `EnvelopesBy`, `OpenEnvelopes`: JSON arrays of envelopes.

`Bound` records `handle`, `address`, `attester`, `delivered` (count) and `deliveredAmount` (ugnot) after any `Claimed` events from the initial payout. Consumers should match events by type and realm regardless of order.

Events emitted: `Created`, `Claimed`, `Sent`, `Bound`, `Rebound`, `Cancelled`, `Refunded`, `Paid`, admin events.

## Web routes (static SPA)

| Route | Purpose |
| --- | --- |
| `/` | Landing: what Flick is, buttons to Send / Request |
| `/send` | amount, note, expiry → generate ed25519 key in browser → Adena `CreateLink` → read the new envelope id from the tx result (return value or `Created` event) → show link `/c#<id>.<secretSeedHex>` + QR + copy/share |
| `/c#<id>.<secret>` | Claim: derive pubkey from seed, `EnvelopeOf(id)` and check `kind==link` and `key==pubkey`, choose address (Adena connect OR paste g1 address), sign claim message locally, `POST /relay/claim`, show result |
| `/request` | address, amount, note → produce `/pay?to=…&amount=…&ref=…&note=…` link + QR (no tx) |
| `/pay` | show request, Adena `PayIfUnchanged` or `Pay`, check the `Paid` event or a matching `PayStatus` update |
| `/confirm#i=<intentId>` (id in the fragment, never sent to the web host; legacy `?i=` is accepted and moved into the fragment) | `GET /api/intent/<id>` → show who/how much/bound? → connect Adena → check `IntentStatus` and `BindingOf` (stop if unavailable, already sent or the receiving address changed) → `POST /api/intent/<id>/sender {address}` → Adena `SendToHandle(handle, minFee, 0, intentID, memo)` with amount+minFee attached |
| `/link#t=<token>&p=<discord\|telegram>` (old `?t=` accepted; the page reads the platform from the token's clear-text part and ignores `p`; the token is removed from the address bar on load), `/link#rebind=<handle>` | Bind page: Adena connect OR paste address, explicit consent text → `POST /api/link` |
| `/mine` | Connect Adena → `EnvelopesBy(addr)` → list with Cancel buttons (Adena `Cancel`); links saved in this browser whose envelope is gone (`EnvelopeOf` empty) and whose expiry has passed are forgotten automatically |

The link secret lives only after `#` and is never sent to any server, log or analytics.

## Server HTTP API

| Method | Path | Body / result |
| --- | --- | --- |
| `POST` | `/relay/claim` | `{id, to, sig}` → `{txHash, height}`; 4xx with `{error, code}` (server re-reads the envelope and verifies the signature against its stored key before broadcasting). Malformed body → 400 `bad_body` / `bad_id` / `bad_address` / `bad_signature`; `to` = the realm's own address → 400 `bad_address`; envelope gone or not a link → 404 `not_found`; signature does not match the stored key → 400 `bad_signature`; another claim of the same link in flight → 409 `claim_in_progress`; the realm refused the claim (VM panic) → 409 `claim_rejected` (friendly message, never raw chain text, plus `reason`: `gone`, `bad_signature`, `bad_recipient`, `session_key` or `other`); the link's relay fee does not cover the simulated gas × 1.05 at the chain's gas price → 409 `fee_too_low` (the broadcast never attaches more gas fee than the relay fee); queue full → 503 `busy`; relayer out of gas money → 503 `relay_unfunded`; chain/gnokey unreachable → 503 `chain_unavailable`; the broadcast got no clear answer (gnokey timeout, transport timeout/reset: it may still land) → 503 `claim_pending` (not a relay-side code: clients must not resubmit, only watch the envelope); any other broadcast failure (refused by the node, failed on chain) → envelope still there: 503 `chain_unavailable`, gone: 404 `not_found`; the claim answers within 45 s of its arrival, chain reads and queue wait included: past that 503 `claim_pending` if the broadcast had actually started and no clear failure is known yet, else 503 `busy` (a job not yet started is dropped, never run late); `fee_too_low` is remembered per envelope id for 30 s, whatever the `to`; chain gas price above the server's maximum → 503 `gas_price_high` (checked before the fee check, so a price spike never shows up as `fee_too_low`) |
| `POST` | `/api/intent/:id/sender` | `{address}` → set-once: the confirm page registers the connected Adena address **before** asking Adena to sign; the bot then polls `IntentStatus(address, id)`. Second call with a different address → 409 `sender_set`; intent no longer pending → 409 `not_pending`. After the intent's TTL → 410 `intent_expired`. Same address again → 200 `{ok: true}`; bad address → 400 `bad_address`; unknown id → 404 `not_found`. |
| `GET` | `/api/intent/:id` | `{id, platform, recipientHandle, recipientName, recipientUsername?, senderName, senderUsername?, amount, memo, status, recipientBound, recipientAddress?, expiresAt}` (`*Username` = real platform @username when there is one; names are stored with control, bidi and invisible characters removed; `status` = `pending` \| `confirmed` \| `expired` \| `mismatch`); unknown or malformed id → 404 `not_found` |
| `GET` | `/api/link/verify` | Isolated Turnstile frame on the API origin. Available when configured. |
| `POST` | `/api/link` | `{token, address, proof?, code?}` → `{txHash, delivered, deliveredAmount, remaining, remainingCapped}`; when the handle already receives at that very `address` (a retry whose first answer was lost although its `Bind` landed) → 200 with `alreadyLinked: true`, `txHash: ""`, nothing sent (checked before the cached refusals below, so such a retry is never answered with a cached `bind_rejected`); bound to another address → 409 `already_bound`; the token's nonce is stored before the broadcast, so a server crash between the two costs the user that token (they ask the bot for a fresh one) (the server delivers what `Bind` did not pay with `ClaimPending` and waits up to ~8 s for it before replying; `remaining` = the latest confirmed number still waiting after binding, or `null` if the read failed, including on a same-address retry, `remainingCapped` = true only when the realm's daily cap for new addresses stopped delivery, otherwise delivery may still be pending); invalid token → 400 `bad_token`; bad body / address → 400 `bad_body` / `bad_address`; token already used → 409 `token_used`; expired → 410 `token_expired`; no `BIND_SECRET` → 503 `not_configured`; broadcast failed → 502 `broadcast_failed`; queue full → 503 `busy`; chain gas price above the server's maximum → 503 `gas_price_high`; attester out of gas money → 503 `relay_unfunded`; realm refused (VM panic) → 409 `bind_rejected` (friendly message, plus `reason`: `already_bound`, `attester`, `bad_address`, `bad_handle` or `other`; the realm's own address is refused locally the same way; a refusal is remembered per (handle, address) for 5 min, an inactive attester for 1 min for every Bind; the token comes back after a realm refusal at most 3 times); chain unreachable → 503 `chain_unavailable`. After `broadcast_failed`, `busy`, `gas_price_high`, `relay_unfunded` and `chain_unavailable` the token stays usable |
| `POST` | `/api/estimate` | `{caller, publicKey?, func, args, send}` → `{chainId, realm, fee, deposit, refund}`. Amounts are decimal strings in ugnot. The optional caller public key is a base64 compressed secp256k1 key from Adena. |
| `GET` | `/api/settlement/:id` | `{chainId, realm, id, settlement}`. A known result includes `height` and `fate` (`claimed`, `cancelled` or `refunded`). A null result means no confirmation is indexed yet. |
| `GET` | `/api/health` | `{ok, chainId, realm, chain, db, relayer, attester, relayerBalance, attesterBalance, minGasBalance, lowGas, balanceUnknown, gasPriceHigh, linking?}` (`cache-control: no-store`); `ok:false` + HTTP 503 when the chain is down (`chain:false`, probed at most every 10 s), the SQLite database rejects writes (`db:false`, e.g. disk full; probed at most every 10 s), a key holds less than `MIN_GAS_BALANCE_UGNOT` or is missing from the keybase (`lowGas`), a key's balance can't be read (`balanceUnknown`, `null` balance; usually the chain is unreachable — not reported as low), or the chain gas price is above `MAX_GAS_PRICE_UGNOT_PER_1000`. The attester only counts when the server binds. A configured linking monitor also reports degraded health while linking is paused or unavailable |
| `POST`/`GET` | `/api/rpc` | optional read proxy (GET: `?path=&data=`): `abci_query` for `vm/qeval`, `vm/qrender` paths of the realm, and `auth/gasprice` (empty data). POST also accepts `tx` with only a base64 32-byte `hash` and returns successful events from this realm. 400 `bad_method` / `bad_path` / `bad_data`, 403 `bad_realm` |


### Cost previews and payment history

The estimate endpoint builds an unsigned `CreateLink`, `SendToHandle`, `Pay`, `PayIfUnchanged` or `Cancel` call for the configured realm. The server checks the chain ID and gas price and queries `.app/simulate`. The estimate includes a 10% gas margin. Storage deposits and refunds appear separately. The final cost can change in Adena or with chain state. The server limits previews to 30 per minute per IP, four concurrent simulations and 2 KB per request.

The browser sends public transaction fields, including the proposed note, to the API for simulation before approval. The private link seed stays in the browser. If the preview fails, users can retry or explicitly choose to review costs in Adena. A higher estimate requires another review before the wallet opens.

My Flicks checks saved link IDs against a local SQLite index of successful realm events. Set `FLICK_HISTORY_FROM` to the deployment block to backfill older outcomes. The default of zero starts near the tip. The server resumes from saved progress and isolates each chain and realm. Clients can check an uncertain cancellation again using the original transaction hash. A missing envelope alone cannot confirm cancellation.

The web client allows 12 seconds for estimates, 8 seconds for history, 15 seconds for site settings and chain reads, and 60 seconds for API responses including body transfer. A successful sender registration must return `{"ok":true}`. A successful link must return a transaction hash or `alreadyLinked: true`. A missing claim receipt starts a status check.

Every error body is `{error, code}` (plus `reason` where noted above). On any route: per-IP rate limit (per minute: `/relay/claim`, `/api/link`, `/api/intent/:id/sender` 10; `/api/intent/:id`, `/api/health` 60; `/api/rpc` and `/api/settlement/:id` 120, `/api/estimate` 30) → 429 `rate_limited`; any other malformed request (invalid JSON, body over 8 KB) → 4xx `bad_request`; unknown route → 404 `not_found`; chain read failure → 503 `chain_unavailable`; unexpected error → 500 `internal`.

New links can return `turnstile_required` (obtain a fresh proof in the frame), `turnstile_invalid`, `turnstile_unavailable`, `link_code_required`, `link_code_wrong`, `link_code_expired`, `link_code_wait`, `link_code_unreachable` or `link_paused`. Submit the six-digit code as a string alongside the proof when requested. See [verification and monitoring](operations.md).

Public services use separate keybases for **relayer** (ClaimLink, ClaimPending, Refund) and **attester** (Bind). Both hold only gas money.

## Costs measured on gnodev (v1.8.0)

| Call | Gas | Storage delta (deposit at 100 ugnot/byte) |
| --- | --- | --- |
| CreateLink (typical) | ~10-11M | ~300-450 B (~0.03-0.05 GNOT) |
| SendToHandle, waiting | ~12M | ~260 B (+ ~3.5-5 KB once per new bucket) |
| SendToHandle, bound handle | ~10M | ~50 B |
| ClaimLink | ~13M | refund of the envelope bytes to the relayer |
| Bind (2 pending) | ~16.5M | net refund once its storage bucket exists (the first binding in a bucket adds ~4 KB once) |
| Pay (new ref) | ~8M | ~0.3-2.3 KB |
| Cancel | ~9.7M | refund to the sender |

The fee a transaction pays is the whole `gas-fee` attached (tm2 deducts it in full, not just the gas used), so wallets should attach gas wanted close to the need × the chain gas price (`auth/gasprice`, currently 1 ugnot / 1000 gas).
The first write to each bucket (16 per store, 64 for bindings) costs ~3.5-5 KB once, paid by whoever creates it; see "One-time storage buckets" below.

The local deployment simulation used 116,305 bytes and 88,316,319 gas. Storage cost 11.6305 GNOT, bringing the total to 11.7305 GNOT with the script’s 0.1 GNOT gas fee. Verify the simulation on the target network.

## Bot announcement rule

The bot checks the sender, handle, amount and consistency of the direct flag with the envelope ID in `IntentStatus(sender, id)`. A waiting envelope must match that send. If it closed before the first poll, a verified `Claimed` event can confirm delivery. A cancellation, refund or unknown outcome alone cannot confirm it.

### Worst case: 41 envelopes with 140-byte memos on one handle

Measured with `scripts/worstcase.sh` on gnodev.

| Call | Gas |
| --- | --- |
| SendToHandle #1 / #20 / #41 | 13.9M / 15.5M / 16.3M |
| Bind (pays at most 5) | 22.5M |
| ClaimPending(handle, 20) | 40-46M (≈ 2M per delivered envelope; the server uses batches of 5) |


### One-time storage buckets

Hash stores (senders, pending lists, intents, payments, attester counters) have 16 buckets each and bindings 64, created on first use and never deleted. Creating one costs ~3.5-5 KB of deposit (~0.35-0.5 GNOT) once (measured 3.5-4.8 KB); after that, a typical record costs ~260-450 bytes. So while the contract is new, the first users and the attester's first bindings pay a one-time ~0.35-0.5 GNOT extra per new bucket (measured on gnodev). Envelope buckets cover 16 consecutive ids and are deleted when empty, so the first Flick of a new id range also pays ~3.5 KB, refunded to whoever closes the last one.

### Worst case: 100 waiting envelopes

| Call | Gas |
| --- | --- |
| SendToHandle with a 140-byte memo, #1 / #50 / #100 waiting on one handle | 18.2M / 19.3M / 21.1M |
| Bind, 100 waiting, 15 that don't fit today's caps at the front (looks at 20, pays 5) | 51.6M |
| ClaimPending(5): all fit / 15 skipped | 25.7M / 49.1M |
| ClaimPending(20), all fit | 56.4M |

Each envelope skipped because it doesn't fit the caps costs ~1.6M gas. All of these stay under the web app's per-call gas (SendToHandle 40M) and the server's simulation cap (100M); the server delivers in batches of 5. Typical storage per new record once a store's buckets exist: ~300-600 bytes.
