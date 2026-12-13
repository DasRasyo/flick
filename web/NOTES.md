# Implementation notes (web app)

Interpretations where `docs/api.md` was silent or ambiguous. None of them changes the realm or server
contract; items 1-4 describe how the web app uses the server API.

1. **`POST /relay/claim` body**: `{"id": <number>, "to": "<g1…>", "sig": "<128 hex>"}` — `id` is a JSON
   number (api.md does not say number vs string).
2. **`GET /api/intent/:id` parsing is lenient**: `amount` may be a number or a decimal string (ugnot);
   `expiresAt` may be unix seconds, unix ms or an ISO string; `recipientHandle` may be the full realm handle
   (`discord:123`) or the bare numeric id (then `platform` is prefixed). Optional `recipientUsername` /
   `senderUsername` are shown as `@username`; without them the display name is shown as given, never with an
   added `@` (plus the platform: “Ayşe K. on Telegram”). Every `status` other than `pending` (e.g. `confirmed`,
   `mismatch`) closes the page; an empty status counts as pending. On phones, or without Adena, the wallet
   block is replaced by “Sending needs the Adena extension on a computer…” + a share/copy button. A memo the
   chain would reject is shown with an explanation and the send goes without it (never dropped silently).
3. **`POST /api/intent/:id/sender`** is called with `{address}` after Adena is connected and before
   `SendToHandle`; HTTP 409 shows "this confirmation link was already used from another wallet". Before
   registering, the page checks `IntentStatus(address, id)` so a reload after a successful send shows
   the done state instead of sending twice.
4. **`/api/rpc` proxy body** is the same JSON-RPC 2.0 `abci_query` body that is sent to a node. The tx
   lookup fallback (`tx` method) is skipped when `rpcProxy` is on; the `EnvelopesBy` fallback still works.
5. **`/pay` link format**: `amount` is a **GNOT decimal string** with `.` (`amount=2.5`), human-readable in the link;
   an amount with exactly three decimals is written with a fourth zero (`1.1250`) because `1.125` would be
   refused as an ambiguous thousands group. A partly paid fixed request offers “Pay remaining X GNOT”; a fully
   paid one says “This request is already paid” with a secondary “Pay again anyway”.
   `amount=<n>ugnot` is also accepted. `amount` is optional (payer chooses). `note` is untrusted text shown
   as "written by the requester (not verified)"; notes failing the memo rules are dropped. A request counts
   as paid only when `PayStatus.total >= amount` (partial totals show "partially paid"). The client also
   enforces `Pay ≥ Config().minAmount`. A payer needs a matching receipt or a single matching increase to see success. An inconclusive result offers a read-only status check.
6. **Relay fee**: `SendToHandle` always attaches `Config().minFee` (refunded by the realm when delivered
   directly). `CreateLink` attaches max(`minFee`, ⌈1.5 × ClaimLink estimate (12.5M gas) at the chain gas
   price⌉), at most 1 GNOT (`linkRelayFee` in `src/lib/gas.ts`; /send explains when it is above the minimum),
   so links created during a gas spike stay relayable ([decision 33](../docs/decisions.md)). /send and /confirm show amount + fee + network fee (+ a ≈0.03 GNOT storage
   deposit estimate, `src/lib/fees.ts`, on /send and on /confirm when the recipient has no receiving address,
   also added to the then-approximate total). The minimum relay fee is always read from `Config().minFee`
   (realm default 0.03 GNOT); no fee is hard-coded in copy. **Gas**: per call (CreateLink/Pay/PayIfUnchanged/Cancel/Rebind 25M,
   ClaimLink 30M, SendToHandle 40M; `gasWanted` 60M for anything else) and `gasFee = ceil(gasWanted × price / gas)`
   from `abci_query auth/gasprice` (also allowed through the server proxy; `{"gas":"1000","price":"1ugnot"}` → 25000
   ugnot for CreateLink), cached 60 s, falling back to `gasFeeUgnot` scaled to the call. `Wallet.call` refuses a
   fee above 1 GNOT or above 15 ugnot per 1000 gas (`gasFeeOk`).
7. **Adena `DoContract`**: current Adena docs no longer list `gasFee`/`gasWanted`; we still pass them
   (`gasFee` as a number of ugnot, `gasWanted` as a number) since Adena has historically used them; Adena
   may override them. The page checks `GetNetwork().chainId` (falls back to `GetAccount().chainId`)
   and offers `SwitchNetwork` → `AddNetwork` (+ switch) when needed.
8. **Envelope id after `CreateLink`**: in order — return value in `deliverTx.ResponseBase.Data`
   (`(N int64)`), the realm's `Created` event, RPC `tx` lookup by hash, then `EnvelopesBy(sender)` matched
   on `key == pubKeyHex`. The browser attempts to save the record **before** signing. If storage fails, copy the link before reloading.
   `/mine` resolves records still lacking an id.
9. **Memo validation** mirrors the realm (≤140 bytes, no C0/C1 controls, no U+200B/C/E/F (U+200D allowed), U+202A-202E,
   U+2066-2069, U+FEFF) with a specific message for invisible/bidi characters.
10. **`Stats()`** no longer has `recipients`; the landing page shows senders with open Flicks instead.
11. **CSP is build-time**: `connect-src` comes from `public/config.json`; changing networks after the
    build requires a rebuild (documented in README). The CSP is in the `<meta>` tag and `_headers`, not in
    `vercel.json` (Vercel reads it before the build, so it would be stale); `check-dist` asserts that. On
    Vercel: `FLICK_CONFIG=… vercel build --prod && vercel deploy --prebuilt --prod`.
12. **Claim secret after reload**: the secret is removed from the URL bar and kept in memory and in this tab's
    `sessionStorage` (`flick.claim.<id>`). Only the public envelope id is kept in the history state.
    Reload, Back and Forward use that id. Opening a bare `/c` without a matching entry shows the paste form.
    Removed after a successful claim or when the Flick is gone/mismatched. Never `localStorage`.
13. **`/link#t=` token** (fragment; `?t=` still accepted; either way the page then replaces the URL with plain
    `/link` via `replaceState`, see 18) is
    accepted if it matches `[A-Za-z0-9._~+/=-]{1,2048}` and is sent unchanged. `/link#rebind=<handle>` reads
    `BindingOf(handle)`, requires the connected Adena account to equal the bound address and calls
    `Rebind(handle, newAddr)`.
14. **Server errors / self-submit**: `ServerError` carries the body's `code` (and `reason` for
    `claim_rejected` / `bind_rejected`); `serverErrorKey` maps every known code to an English message key, so the
    server's English `error` text is shown only for unknown codes.
    Only on /c, only on a computer, and only for relay-side failures (code-less 5xx,
    `relay_unfunded`, `chain_unavailable`, `busy`, `gas_price_high`, `fee_too_low`, …: `RELAY_SIDE_CODES`)
    the page offers "Submit it myself with Adena": the same signed claim is sent as `ClaimLink(id, to, sig)`
    from the user's wallet, who pays the gas and receives the relay fee (the realm pays it to the caller).
    The click re-checks `EnvelopeOf(id)` right before asking the wallet (gone → "just claimed" state, no
    wallet call). 503 `claim_pending` (sent, not yet confirmed) and no answer at all
    (status 0: timeout, network) are not relay-side: the claim button is locked and the page watches
    `EnvelopeOf(id)` every 5 s for 90 s (the server answers within 45 s and drops jobs it hasn't started;
    leaving the page ends the watch at once, `sleepUnlessAborted`).
    Gone → "may have gone through, check wallet {to}"; still there → "did not go through", the claim
    button comes back and self-submit is offered. A 404 after an earlier attempt from this tab to the
    same address also says "may be yours", not "claimed by someone". Once self-submit finds the Flick
    gone, changing the address does not re-enable the claim button.
15. **Amount parsing** mirrors `server/src/util/amount.ts`. Editable fields ask for a choice on `1.000` or `1,000`. The chosen value is written using `formatGnotInput` and validated again. Unambiguous `0,500` needs no extra step. Grouped spaces, multiple separators and trailing separators still require correction. Fixed payment URLs never prompt for an interpretation.
16. **Memo**: U+200D (zero-width joiner, needed by emoji such as 👩‍💻) is allowed, like the updated realm;
    U+200B/C/E/F, bidi controls, U+FEFF and C0/C1 controls are rejected.
17. **Language**. All pages use English, regardless of browser settings or previously saved preferences.
    Users can write notes in any language. A send started on an earlier visit never replaces a newer form.
18. **`/link` platform**: the bind token's first part is base64url(`<handle>|<expiry>|<nonce>`) in clear
    text (only the HMAC is secret), so the consent text names Discord or Telegram from it; a token that names neither is treated as a
    damaged link (an `&p=` in the fragment is ignored). Display only — the server verifies the token. The page
    removes the token from the address bar and the current history entry with `replaceState` as soon as it
    has read it. `POST /api/link`'s `remaining` (Flicks still waiting after Bind and the server's first
    delivery attempt) is shown as “N more are waiting due to a daily limit. Check /claim later.” when `remainingCapped` is true, otherwise “N more are still waiting. Check /claim later.” `alreadyLinked: true` (a retry
    after a lost answer) with nothing delivered or waiting shows “This account already receives at this address —
    nothing else to do.” If `remaining` is null or missing, the page asks the user to check /claim later.
19. **Phones** (no Adena): /send folds the form behind the notice (expandable), /pay and /link#rebind show
    a notice + “Send this page to my computer” (device share sheet / copy) instead of the action; /c shows
    only the picker's phone box (no second onboarding box); /link keeps its one onboarding box (bind links
    are short-lived and personal, so no “send this link to myself”); after linking, “Back to Telegram”
    (`telegramBotUrl`) / “Back to Discord” (`https://discord.com/app`) replaces “Send your own Flick”.
20. **Deadlines**: under an hour left, “12 minutes left (01:56).” instead of “Valid until …”; /mine and
    binding ages round durations to one unit (“3 days”). A non-breaking space is inserted between a number
    and “GNOT” in every translated string (`keepUnit` in `src/i18n/index.ts`).
21. **Per-network builds**: `FLICK_CONFIG=public/config.<network>.json npm run build` (README).
22. **UI polish**: /confirm shows the deadline as a live “14 minutes left (01:54)” under an “Expires”
    label (the date when an hour or more is left); its success page is titled “{amount} GNOT sent to {name}”,
    drops the amount row and offers “Back to Discord/Telegram” (`backToChatUrl`, exported from
    `pages/link.ts`) next to “My Flicks”. On desktop without Adena, every address picker switches to “Paste an address”
    (unless the tabs were already used); on /c the 3-step onboarding box is the only install help (the
    picker's `onboardingShown` option) and it hides once a valid address is entered. A paid /request shows
    the coin burst and “You got paid!”. After a claim, one
    “Send a Flick to someone” button: /send on a computer; on a phone it shares an invitation to try Flick
    (site URL only, never a claim link). Sentences with an inline link use a `{mine}` placeholder (`withLink`).
23. **Wallet session**: “Disconnect” is remembered for the tab (`sessionStorage` `flick.disconnected`), so
    the silent reconnect on page load does not undo it; Connect clears it. When Adena’s account differs
    from the one the page used, the call stops before signing (`WalletError` `accountChanged`, translated)
    and the page re-reads the account. A malformed `/api/intent` body is a 502 `bad_response` server error.

- **Saved links limit:** the browser keeps 200 saved links and one staging slot for a pending approval. Rejecting that approval frees the slot. Completing it evicts an expired link first, then the oldest link from the network with the most records. The GNOT is never at risk (the sender can still cancel from the on-chain list in /mine), but that link can no longer be re-shared from this browser.
