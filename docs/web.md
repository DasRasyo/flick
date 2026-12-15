# Web app (`web/`)

A static SPA (Vite + vanilla TypeScript) that talks to three things only: the chain RPC (reads via
`vm/qeval`), the Adena browser extension (all user transactions) and the Flick server (claim relay,
bot intents, account linking). Run, configure and deploy instructions: `web/README.md`. Interpretations
of `docs/api.md`: `web/NOTES.md`.

## Flows

The paths below use the Onyx and local format. Mainnet prefixes the four action
paths with `/mainnet` (for example, `/mainnet/c#<id>.<seed>`). See
[network migration](operations.md#switching-the-original-site-to-mainnet).

**Send by link** (`/send`): read `Config()` → user enters amount / note / expiry → browser generates a
random 32-byte ed25519 seed (the *link key*; not a wallet) → local record saved → Adena
`CreateLink(pubKeyHex, relayFee, expiryHours, memo)` with `amount + relayFee` attached, where relayFee =
max(`Config().minFee`, ⌈1.5 × ClaimLink estimate (12.5M gas) at the chain's gas price⌉), at most 1 GNOT (the
breakdown says why when it is above the minimum) → envelope id from the
tx result → link `https://<app>/c#<id>.<seedHex>` + QR + share. If the first `Config()` read failed, it is
read again on submit. If the previous fee was missing, or the amount, note, fees or expiry changed, the page asks the sender to review the new details. An expiry longer than `maxExpiryHours` is reset to the contract default. The wallet checks the connection and the form again immediately before asking for approval.

If Adena returns only a transaction ID or its reply is lost, the submitted form switches to read-only recovery. It checks the transaction when available, the sender’s open envelopes and any matching ID recovered in My Flicks. Checking again never submits a second transfer.

**Claim** (`/c#<id>.<seed>`): fragment parsed (text after a complete secret, such as a trailing '.' or
" (expires …)", is ignored; also in the "Open link" box) and removed from the URL bar → `EnvelopeOf(id)`; must be
`kind == link` and `key == pubkey(seed)` → recipient pastes a `g1` address (with a double-check box) or
connects Adena → claim message `flick-claim:<chainId>:<realmPath>:<id>:<pubKeyHex>:<to>` built locally
and compared with the realm's `ClaimMessage()` → signed in the browser → `POST /relay/claim {id,to,sig}`.
A relayed claim requires no wallet signature or gas payment from the recipient. The secret stays in this tab's `sessionStorage` so a reload
works (removed after the claim). Only the public envelope id is stored in browser history. Back and Forward use the id on that specific entry, even if both entries show `/c`. A fresh `/c` page asks for the link. Phone users without a wallet are told to set up Adena on a computer (the
expiry is shown) and get a "Send this link to myself" button (device share sheet, else copy) with a warning;
people with no wallet at all see a 3-step onboarding box (Flick never creates wallets; hidden once a valid
address is entered); on a computer without Adena every address picker (/c, /request, /mine, /link) switches
to "Paste an address" unless the tabs were already used, and on /c the onboarding box is the only install
help. The success page says "{amount} GNOT is yours!". After the
claim, one "Send a Flick to someone" button: /send on a computer, an invitation to try Flick (device share
sheet) on a phone. For an explicit relay-side refusal such as `relay_unfunded`, desktop users can submit the signed
`ClaimLink(id, to, sig)` with Adena. They pay gas and receive the relay fee. The page checks `EnvelopeOf(id)` again before asking the wallet and hides the option when the network fee exceeds the configured caps.

If the relay times out, returns no receipt or reports `claim_pending`, the page watches the envelope for up to 90 seconds. A successful final read must show it still open before a retry is offered. If that read fails, **Check claim status** reads the chain again without submitting another transfer. If the envelope disappeared, the page shows which wallet to check. A reload in the same tab can recover that address.

**Request / pay** (`/request`, `/pay`): request links carry `to`, optional `amount`, a random 12-char
`ref` and an optional note. Open requests use `Pay(to, ref)`. Fixed amounts use
`PayIfUnchanged(to, ref, expectedTotal)`. The requester polls `PayStatus(to, ref)` while the result is open. An open request keeps updating its total after each contribution. The first payment triggers the celebration once. Fixed requests stop polling when fully paid. The payer checks the status on load, before signing and after submission.
The request is paid when `total >= amount` (the requester's page then shows a coin burst,
"You got paid!" and "Paid ✓ — X GNOT received"). Partly paid → "Pay remaining X GNOT" (a remainder
below the 0.1 GNOT minimum payment → pay the minimum, explained; the requester sees "Almost paid"); fully
paid → "This request is already paid", a "pay again only if asked" lead and a secondary "Pay again anyway".
The payer checks the on-chain total again before opening the wallet. If the total changed, the page shows the updated amount and asks for another click. If the lookup fails, the page stops before signing. For a fixed amount, the realm compares the reviewed total in ugnot with the recorded total before forwarding funds. If another payment settled during approval, the stale transaction fails and the page refreshes. The chain may still charge a network fee. A new, intentional payment can use the updated total. Open requests allow independent contributions.
The payer sees “Payment sent” after a matching `Paid` event or a single payment increment with the expected payer and amount. If concurrent payments make the total inconclusive, the page checks the transaction by ID where direct RPC is available. A lost wallet response or a timeout leaves the payment page in a read-only state. “Check payment status” never asks for another signature. An explicit rejection allows another attempt. If the status remains unclear, check the wallet history before starting another payment.
On phones the pay button is replaced by "send this page to my computer". `/request` enforces `Config().minAmount`.

The confirmation screen checks the address at review time. The transaction targets the chat handle. The realm resolves the receiving address when the transaction executes, so a later address change can still take effect.

**Bot sends** (`/confirm#i=<id>`, id in the fragment; legacy `?i=` accepted and moved into the fragment with `replaceState`): `GET /api/intent/:id` → shows recipient, amount, memo and whether the
handle has a receiving address (`BindingOf`, with age and a separate amber probation note), a breakdown (amount,
relay fee from `Config().minFee`, exact network fee, plus a ≈ storage deposit when the handle has no receiving
address, total), the deadline as a live "N minutes left (HH:MM)" countdown; only `pending` intents can be confirmed; phones / no Adena get a "send this page to my
computer" notice instead of the wallet block → connect Adena → check `IntentStatus` and `BindingOf` (a failed read stops the action before sender registration, a changed receiving address requires another review) →
`POST /api/intent/:id/sender {address}` (set-once) → `SendToHandle(handle, minFee, 0, intentId, memo)` →
poll `IntentStatus(address, intentId)` → "{amount} GNOT sent to {name}" ("Your transaction is confirmed on chain.") with "My Flicks" and "Back to Discord/Telegram". The receipt records the original send. My Flicks shows whether cancellation is still available. An unknown or expired intent (404/410) says "This
confirmation link has expired. Ask the bot for a new one." with no retry button.
The client requires an explicit sender acknowledgement before asking Adena to sign. If a transaction hash is available but the chain status cannot be confirmed, the page displays the transaction ID and asks the sender to check it before sending again.

**Receiving address** (`/link#t=<token>`, token in the fragment; legacy `?t=` accepted): explicit consent
("your Discord user id will be publicly linked to this address on chain…"; the platform comes from the
token's clear-text payload; a token that names no platform is shown as an invalid link). The token is taken
out of the address bar and the current history entry as soon as the page reads it (kept in memory for
re-renders). Then address
(Adena or paste) → `POST /api/link` → delivered count, plus `remaining` Flicks to check later with `/claim`. The page explains a confirmed daily limit without promising a delivery time. A retry answered `alreadyLinked` with nothing waiting says the account already
receives at this address. **Change it** (`/link#rebind=<handle>`): shows `BindingOf(handle)`; the
connected Adena account must be the bound address; Adena `Rebind(handle, newAddr)` (phones get a "send this
page to my computer" notice instead).

For a self-submitted claim, cancellation or receiving address change, the browser checks the matching realm event in the wallet response or transaction lookup. Rebinding can also be confirmed by reading the new address. A transaction ID alone leaves the outcome unconfirmed.

**My Flicks** (`/mine`): `EnvelopesBy(address)` with countdowns, "To a Discord user" labels instead of raw handles, "view on chain" (gnoweb
`:e/<id>`), Cancel (Adena `Cancel(id)`, sender only), plus links saved in this browser (copy / QR /
forget; a saved link whose envelope is gone on chain and whose expiry has passed is forgotten automatically,
one that is still open is kept). The browser checks saved rows near the viewport and offers a read-only retry if the query fails. Sharing is available while the sender, id and link key match a live envelope, including the interval between expiry and refund. Saved links are listed 50 at a time ("Show N more"); damaged records in
`localStorage` are skipped. The browser keeps 200 saved links plus one staging slot for wallet approval. Rejecting the new request releases its slot. After a successful approval, expired links go first, then the oldest link from the network and contract with the most records. A failed storage read prevents writes over existing records. If the browser refuses a write, the sender sees a warning to copy the link immediately. A temporary copy remains available in My Flicks during navigation in the same tab and disappears on reload. A late wallet response cannot restore a link the user already forgot.

## Security properties

- No user keys, wallets or seed phrases are ever created; the link key is single-purpose and lives only
  in the link fragment, memory, the claiming tab's `sessionStorage` (until claimed) and (for the sender) `localStorage`.
- The claim secret (`/c#…`) and the one-time bind token (`/link#t=…`) are taken out of the address bar
  and the current history entry (`replaceState`) as soon as the page reads them.
- Wallet calls stop before signing when Adena's account is not the one the page showed (`accountChanged`);
  "Disconnect" is remembered for the tab, so the silent reconnect on load does not undo it.
- Strict CSP (no inline script/style, `connect-src` = self + configured RPC + server), `no-referrer`,
  with a separate API-origin frame for [verification](operations.md). Only that frame loads Turnstile. The wallet page still allows only local scripts.
- Untrusted text (memos, notes, names, errors) is rendered as text nodes only; memo rules mirror the
  realm (control, invisible and bidi characters rejected).
- Editable amounts on `/send`, `/request` and open-amount `/pay` use exact `bigint` arithmetic. A single decimal point or comma followed by three digits after a nonzero whole part prompts a choice. On `/send` a choice above the current maximum is disabled. Choosing fills the field and leaves confirmation to the user. Multiple separators, grouped spaces and ambiguous fixed payment URLs are still rejected.
- Gas per call (CreateLink/Pay/PayIfUnchanged/Cancel/Rebind 25M, ClaimLink 30M, SendToHandle 40M), fee from the chain's
  `auth/gasprice` (fallback `gasFeeUgnot`, scaled), shown exactly; a fee above 1 GNOT, or above 15 ugnot per 1000 gas (the server's
  `MAX_GAS_PRICE_UGNOT_PER_1000` default), is refused (hostile RPC/proxy guard).
- Per-network builds: `FLICK_CONFIG=public/config.onyx.json npm run build` derives CSP, `_headers`,
  `dist/config.json` and the CSP-less `vercel.json` headers from one validated file (placeholders refused;
  `check-dist` asserts the meta CSP matches `dist/config.json`; on Vercel deploy with `--prebuilt`).
- Dev-only fake-wallet hook (`window.__FLICK_TEST_WALLET__`) is compiled out of production builds.

## Tests

`npm test` (Vitest): qeval parser (real chain responses, all Go escapes), GNOT/ugnot conversion, bech32,
link fragments, claim message + signature against a vector computed with Go's `crypto/ed25519`
(`tools/devsign`), tx-result parsing and chain error extraction, memo rules, config validation,
request/pay link round-trip, English copy, placeholders, plurals and number formatting,
ambiguous amounts, `/link` fragment token parsing, gas fee from the gas
price, per-call gas + 1 GNOT fee ceiling, og URL rewriting, pay minimum top-up, bind-token platform, /api/link `remaining`, rounded durations, build config
validation, more UI copy (no "Gno address", no hard-coded 0.02 fee), inline-link sentences,
"Back to" links, the shared storage-deposit estimate. `npm run e2e` (mocked) and `node e2e/real.e2e.cjs` (gnodev + server) in a browser.
