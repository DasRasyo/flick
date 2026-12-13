# Flick architecture

```
                 ┌──────────────────────────── gno.land ────────────────────────────┐
                 │  realm gno.land/r/<DEPLOYER>/flick                               │
                 │  envelopes · handle bindings · pending lists · pay records       │
                 │  CreateLink ClaimLink SendToHandle Bind ClaimPending Rebind      │
                 │  Cancel Refund Pay PayIfUnchanged · queries · Render (gnoweb)    │
                 └───────▲───────────────────────▲────────────────────────▲─────────┘
        Adena-signed txs │             relay/attester txs (gnokey)        │ reads (abci_query)
                         │                        │                        │
 ┌───────────────────────┴───┐          ┌─────────┴──────────────────────────┴───────┐
 │ Web app (static)          │  HTTPS   │ API + isolated attester signer              │
 │ /send /c /request /pay    │ ───────► │ relay: POST /relay/claim → ClaimLink        │
 │ /confirm /link /mine      │          │ keeper: Refund expired, ClaimPending        │
 │ link key lives after '#'  │          │ bot core: intents (SQLite), bind tokens     │
 └───────────────────────────┘          │ adapters: Discord (discord.js), Telegram    │
                                        └──────────────────────────────────────────────┘
```

## Link claim, step by step (who pays whom)

```mermaid
sequenceDiagram
  Sender->>Realm: CreateLink(pubKey, fee) + GNOT (Adena)
  Sender-->>Recipient: link /c#id.seed (secret never leaves browsers)
  Recipient->>Recipient: sign "flick-claim:chain:realm:id:pubKey:to"
  Recipient->>Relay: POST /relay/claim {id,to,sig}
  Relay->>Realm: ClaimLink(id,to,sig)
  Realm->>Recipient: amount
  Realm->>Relay: fee (+ storage deposit refund)
```

## Discord / Telegram send, step by step

```mermaid
sequenceDiagram
  participant Sender
  participant Bot as Bot (server)
  participant Web as Web app
  participant Realm
  participant Recipient
  Sender->>Bot: /flick @ayse 5
  Bot->>Bot: store intent (SQLite)
  Bot-->>Sender: private confirm link (/confirm page)
  Sender->>Web: open confirm page, connect Adena
  Web->>Bot: POST /api/intent/:id/sender {address}
  Sender->>Realm: SendToHandle(handle, minFee, 0, intentId, memo) + GNOT (Adena)
  Bot->>Realm: poll IntentStatus(sender, intentId)
  Bot-->>Recipient: channel announcement with a Claim button
  Recipient->>Bot: press Claim
  Bot-->>Recipient: single-use 10-minute bind link (/link page)
  Recipient->>Web: open /link, connect Adena or paste an address
  Web->>Bot: POST /api/link {token, address}
  Bot->>Signer: Validated social link and Turnstile proof
  Signer->>Realm: Bind(handle, address) after verification and budget check
  Realm->>Recipient: up to 5 waiting envelopes
  Bot->>Realm: ClaimPending(handle, 5) for the rest (relayer key)
  Note over Sender,Realm: Later sends within the applicable limit are delivered directly (fee returned)
```

## Keys

| Key | Where | Holds | Worst case if stolen |
| --- | --- | --- | --- |
| Admin (deployer) | The deployer's offline wallet | Nothing beyond its own balance | Pause new deposits, tune limits within hard caps, register an attester immediately during the first 72 hours and with a 48-hour delay thereafter; cannot move funds or block exits |
| Relayer | Server | Gas money only | Its own gas money; cannot change any recipient |
| Attester | Isolated signer | Gas money only | Link not-yet-linked chat accounts to itself, capped on-chain (500 links per attester per 24-hour window, 1,000 GNOT/day per new link for the first seven days, 1,000 GNOT/day of previously waiting GNOT); admin removes it and revokes its recent links |

## Flows

**Send by link.** Browser makes a one-time ed25519 key → sender signs `CreateLink(pubKey, fee, expiry, memo)` in Adena with amount+fee attached → link `/c#<id>.<seed>`. Recipient opens it, picks an address (Adena or pasted), the browser signs `flick-claim:<chain>:<realm>:<id>:<pubKey>:<to>` with the link key and posts it to a relay → relay verifies and sends `ClaimLink(id, to, sig)` → realm verifies the signature and pays `to` the amount and the relay the fee.

**Send to a handle.** `/flick @ayse 5` → bot stores an intent and DMs/ephemerally shows a confirm link → sender signs `SendToHandle("discord:<id>", fee, 0, intentId, memo)` in Adena. If `discord:<id>` is bound and the payment fits the applicable limits, the realm delivers immediately and returns the fee; otherwise the envelope waits on the handle. The confirm page first registers the sender address with the bot; the bot polls `IntentStatus(sender, intentId)` and announces in the channel with a Claim button.

**First claim on a platform.** The recipient presses Claim → the platform tells the bot who pressed → the bot gives them a single-use 10-minute bind link (HMAC over the handle) → they choose an address → the attester key sends `Bind(handle, address)` → the realm records the binding once and pays up to 5 waiting envelopes (more via `ClaimPending`, callable by anyone).

**Pay me.** `/request` builds `/pay?to=…&amount=…&ref=…` (no tx). The payer signs `Pay(to, ref)` for an open request or `PayIfUnchanged(to, ref, expectedTotal)` for a fixed request. The latter checks the outstanding total before forwarding funds. Both calls record the payment under `(to, ref)`.

**Cancel / refund.** The sender can `Cancel` any unclaimed envelope. After expiry anyone can `Refund` it to the sender and earns the fee; the keeper attempts this when the relay fee covers gas. The envelope stays claimable until it is settled.

## Why this shape

- One immutable realm, no upgrade hook: the attack surface is small and the rules are fixed in code (hard caps are constants; the admin can only tune limits below them).
- A recipient using the relay needs no gas because a relay pays it and is paid by the sender's relay fee (plus the storage refund of the envelope).
- No server-side custody: the API and [private signer](operations.md) hold separate gas keys. The realm applies the binding limits independently.
- Reads are free (`vm/qeval` JSON views); the web app needs no backend except for relaying and bot features.
- Storage-deposit-aware data layout (see `realm/store.gno`): ~300-450 bytes per envelope; the first write into each new storage bucket costs a one-time ~0.35-0.5 GNOT. Envelope buckets cover consecutive ranges of IDs, so new ones continue to appear.
- Coins are accepted only from direct user calls (`receiveUgnot` checks `cur.Previous().IsUserCall()`), so other realms and DAOs cannot fund a Flick. This is deliberate: the sender recorded on the envelope is always the wallet that signed, which is who `Cancel` and `Refund` pay back. Composability can come in a later version.
