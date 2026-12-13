# Flick security model

Flick holds waiting GNOT in the realm. Anyone with a complete claim link can choose its destination. For chat transfers the attester establishes the initial receiving address, so a mistaken or malicious binding can route payments to the wrong person. Daily limits apply during the first seven days, and the admin can revoke recent bindings from a removed attester. The project has no independent professional audit.

## Who can do what

| Actor | Can | Cannot |
| --- | --- | --- |
| Sender | Lock their own GNOT; cancel their unclaimed envelopes at any time | Touch anyone else's envelope |
| Link holder | Choose the one address a link envelope is paid to | Change amount or fee |
| Relay (anyone) | Submit a pre-signed claim and earn the relay fee | Change the recipient: the link key's signature covers recipient, envelope id, chain id and realm path |
| Attester (bot key) | Bind a handle that has **no** binding yet to an address, paying what waits for it (within the daily cap) | Overwrite an existing binding; touch link envelopes; touch GNOT sent to handles bound more than 7 days ago; exceed the daily cap; touch any wallet |
| Bound address | Move its handle's binding to a new address (`Rebind`) | Affect other handles |
| Admin (deployer) | Pause **new** deposits; add attesters (active only after a public 2-day delay, except in the first 3 days after deploy) and remove them; revoke < 7-day-old bindings made by a removed attester; tune limits within hard-coded caps; rotate admin in two steps | Be an attester; move funds; stop claims, cancels or refunds; exceed caps; change code; act through a session key. (Lowering the daily caps to their floor can delay deliveries to bindings younger than 7 days; a Flick that expires meanwhile becomes refundable to its sender.) |
| Anyone | Refund an expired envelope to its sender (earning its fee); deliver waiting envelopes of a bound handle to the bound address (earning fees) | Redirect any payout |

## Invariants (checked throughout the tests)

- Realm balance = Σ (amount + fee) of open envelopes. `Pay` or `PayIfUnchanged` forwards in the same transaction and keeps nothing.
- Every open envelope is in exactly its sender's list, and handle envelopes in their handle's pending list, whose total matches.
- State is updated before any coin moves.
- By design, `SetPaused` blocks only `CreateLink`, `SendToHandle`, `Pay` and `PayIfUnchanged`; `ClaimLink`, `ClaimPending`, `Bind`, `Rebind`, `Cancel` and `Refund` keep working.

## Property → test

Run with `cd realm && GNOROOT=~/gno-v1.8.0 gno test -v .` (gno v1.8.0).

| Property | Test |
| --- | --- |
| Pause keeps exits open | `TestPauseKeepsExitsOpen` |
| No cross-chain or cross-envelope replay of a claim signature | `TestLinkOtherChain`, `TestLinkSameKeyTwice` |
| Intents can't be squatted | `TestIntentSquatting` |
| Probation and daily caps; per-attester bind limit | `TestHandleCaps`, `TestBindAndSendInSameBlock`, `TestStoreCleanupAndBindLimits` |
| Attester activation delay; two-step admin transfer | `TestAttestersAndAdminTransfer`, `TestBackupAttesterTiming` |
| Only the bound address can rebind | `TestRebind` |
| Admin limits stay within hard caps | `TestAdminLimits`, `TestRaisedTransferLimits` |
| Realm balance == Σ(amount + fee) of open envelopes, indexes consistent | `checkBooks` (in `helpers_test.gno`), checked throughout every scenario |

## Verify it yourself

Read the live settings straight from the chain (no server involved; use `https://rpc.latest.testnets.gno.land:443` for Onyx):

```bash
gnokey query vm/qeval -remote https://rpc.gno.land:443 -data 'gno.land/r/<DEPLOYER>/flick.Config()'     # admin, pause flag, current limits
gnokey query vm/qeval -remote https://rpc.gno.land:443 -data 'gno.land/r/<DEPLOYER>/flick.Attesters()'  # attester keys and when each becomes active
gnokey query vm/qeval -remote https://rpc.gno.land:443 -data 'gno.land/r/<DEPLOYER>/flick.Stats()'      # envelopes, open, delivered
```

Where the numbers are defined, in [`realm/flick.gno`](../realm/flick.gno): the hard caps are constants (`capMaxAmount` … `capBindsPerDay`, lines 34-41) that no transaction can change; the default limits are the `limits` block (lines 136-146), which `SetLimit` can only move within those caps; the attester delay and bootstrap period are `attesterDelay` and `bootstrapPeriod` in the same constant block.

## Signatures

Claim message: `flick-claim:<chainId>:<realmPath>:<envelopeId>:<pubKeyHex>:<to>` signed with the one-time ed25519 link key, verified on-chain with `crypto/ed25519`. Replays fail across chains (Onyx vs mainnet), across deployments (realm path) and across envelopes (id), even if a key is reused.

## Residual risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Attester key stolen (aggregate) | The attacker binds many fresh handles and receives what is later sent to them | At most 500 new bindings per attester per fixed 24-hour window by default (admin-tunable up to 2,000), each with a default incoming limit of 1,000 GNOT/day during its first 7 days; the admin removes the attester and revokes its bindings. Discord and Telegram share the quota when using the same attester. The quota limits the number of new bindings, not total spending. |
| Attester key stolen | Attacker can bind not-yet-bound handles to their own address and take what waits for them or is sent later | During the first two days, GNOT already waiting when the binding was made counts toward a global cap (1,000 GNOT / 24 h by default; admin-tunable, hard cap 10,000), and subsequent sends count toward a per-binding cap (1,000 GNOT per 24 hours by default, hard cap 10,000); after two days all remaining amounts share the per-binding cap until day seven. Admin removes the attester in one tx and revokes its recent bindings (`RevokeBinding`). Senders can cancel. Users bound more than 7 days ago are unaffected. |
| Admin key stolen | Attacker can pause deposits, announce a malicious attester (active immediately during the first 72 hours and after a two-day delay thereafter), tune limits within caps | Caps are constants in code; the admin cannot be an attester, move funds or block exits. After the initial 72 hours the delay gives senders time to cancel. Admin key never lives on the server. |
| Platform account stolen (Discord/Telegram) | Attacker can claim what waits for that account | Platform security; per-handle caps; UI warning. |
| Link leaked | First opener claims it | Links are bearer instruments, stated clearly in the UI; sender can cancel until claimed. |
| Phishing site | User signs a wrong transaction | Strict wallet-page CSP, Turnstile confined to the separate API frame; Adena shows the call; bot links only to its own domain. |
| Wrong pasted address | Funds go to the wrong address | bech32 checksum validation and an explicit confirmation step. |
| Intent squatting | Fake bot announcement | Intents are stored per sender; the confirm page registers the sender address with the bot first; the bot verifies amount, handle and that the envelope still exists before announcing. |
| Session keys | A leaked app session could act as the account | Admin functions and `Rebind` reject session keys. |
| Griefing a handle with dust | Block new sends to a handle | Minimum 0.1 GNOT per envelope, ≤ 100 waiting per handle, each deposit remains locked until delivery, cancellation or refund. |
| Bucket bloat (gas DoS) | Writes get expensive | Records are bucketed; stale intents (>1 day) and payment records (>90 days) are pruned on write; per-sender cap of 100 open envelopes. |
| Privacy | Handle ↔ address link is public on-chain | Explicit consent text on the bind page; the binding records a numeric platform ID and address. Envelope notes are public. The bot stores names and intent details in SQLite. |
| Realm bug | Locked funds at risk | Narrow scope, tests of every public entry point incl. an accounting invariant checked throughout every scenario, a default limit of 500 GNOT per envelope and 500 GNOT pending per handle (hard maximum of 5,000 GNOT each), pause for new deposits, internal security reviews (no independent professional audit yet). |

See [operating controls](operations.md) for the private signer, hashed activity counters, step-up verification and budget pause. The API remains trusted to verify chat identities.

Daily caps use fixed 24 h windows that restart at the first use after the previous window ends, so over any rolling 24 h the worst case is up to 2× each cap (e.g. a full window used just before it ends, then a fresh one).

## Storage deposit economics

Every byte added to realm state costs its signer 100 ugnot; deleting bytes refunds the deleter. Flick stores records compactly (~300-450 bytes per envelope, ~0.03-0.05 GNOT; the first write into each new storage bucket costs a one-time ~0.35-0.5 GNOT including for later ranges of envelope IDs). When a relay claims an envelope it receives that refund, which is part of what pays for relaying. Nothing lets a third party make someone else pay deposit.

## Operational rules

- Relay and attester are separate keys holding only gas money; the admin key stays in the deployer's offline wallet.
- The server never sees link secrets (they live after `#` in the URL) or user keys; it logs no tokens.
- Bind links are single-use, expire after 10 minutes and are HMAC-bound to the platform user id (a failed `Bind` gives the link back: after a realm refusal at most 3 times).
- The server simulates each transaction and stops if simulation fails. Both the server and web app accept gas prices up to 15 ugnot per 1,000 gas by default. Above that price the server stops broadcasting and the web app refuses to sign. The web app also caps the network fee at 1 GNOT per transaction.
- Anyone can run their own relay and keeper: if our server disappears, funds are still claimable and refundable (see `docs/run-your-own-relayer.md`).
