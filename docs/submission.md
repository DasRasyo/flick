<!--
Draft for DoraHacks Details. Replace every placeholder and remove this comment.
Use the first two lines below only for a verified, live mainnet deployment.
For an earlier testnet entry, label mainnet as pending. Remove unavailable links.
Verify every public link in a signed-out browser. Publish a completed demo
transaction only. Never paste the private claim link, QR code or bot login URL.
-->
Mainnet deployment link: https://gno.land/r/<DEPLOYER>/flick
Mainnet realm or package path: gno.land/r/<DEPLOYER>/flick

## Flick

**The social payment layer for Gno.land.**

[Built on Gno.land](https://gno.land/) · [Open source credits](https://github.com/DasRasyo/flick/blob/main/THIRD_PARTY_NOTICES.md)

Tip a creator on Telegram, reward a contributor on Discord or pay a friend with a private link. To get paid, set an amount and share a payment request.

A username, a message or a private link is all it takes to get started. Your friends don’t even need a wallet yet. They choose a receiving address when they claim. The sender covers a separate relay fee so the recipient can receive the full amount without paying gas. Flick takes no commission.

**See it without a wallet** · [Watch the 90-second demo](<DEMO_VIDEO>) · [Inspect the completed demo claim](<PUBLIC_TX_URL>)

The video shows a team-controlled address starting at zero. The receipt on <DEMO_NETWORK> shows a successful `ClaimLink` transaction for 1 GNOT. Match the destination and amount in the `Claimed` event to the video. The sender and recipient are demo accounts.

## Try it

1. Open [Flick](https://<DOMAIN>) with a funded Adena wallet on the displayed network. Select 0.5 GNOT, review the relay fee, gas and estimated storage cost, then create a link.
2. Open it privately in a second browser. Enter a Gno address you control on the same network, check it and claim through the relay. Compare the receiving balance with the transaction receipt. Anyone with the private link can claim. A manual claim without a relay requires gas.
3. In [Discord](<DISCORD_INVITE>), send `/flick @friend 0.5` and approve in Adena. A new recipient sets their receiving address once. Subsequent payments within the limit go directly to it and return the relay fee to the sender. In [Telegram](https://t.me/<TELEGRAM_BOT>), reply to a message with `/flick 0.5`.

## What runs on Gno

- **Private links.** The realm holds each pending transfer. It verifies an Ed25519 signature covering the chain, realm, envelope, public key and destination. A relay can submit the signed claim without controlling the destination.
- **Chat payments.** The bot attests to the initial address for a chat account. The realm enforces binding and delivery limits, stores the address and routes later payments. The first binding depends on the bot. New attesters added after the first 72 hours have a 48-hour activation delay.
- **Payment requests.** If two wallets approve the same outstanding amount, the realm checks the recorded total before forwarding funds. A stale approval fails. Open requests still accept independent contributions.
- **Recovery.** Senders can cancel unclaimed transfers. Anyone can trigger a return to the sender after expiry. An administrative pause leaves claims, cancellations and refunds available. The realm also supports payment requests and exposes live statistics on gnoweb.
- **Operating costs.** In a [local benchmark](https://github.com/DasRasyo/flick/blob/main/docs/storage-benchmark.md), 63 private links added 31,867 bytes of realm state, down 94.1% from 542,773 bytes in the original implementation. Both totals include all writes. Relay fees and storage refunds help cover claim costs. Actual network prices and hosting costs determine whether the service breaks even.
- **Verification.** Local checks passed for 32 realm tests, 531 server unit tests, 205 web unit tests and 11 integration tests. Browser coverage includes 15 checks on a disposable local chain and 340 checks with simulated responses. The review was internal.

## Deployment and source

- [Onyx realm](https://onyx.testnets.gno.land/r/<DEPLOYER>/flick) · Deployer on both networks `<DEPLOYER>`
- [Source and setup](https://github.com/<ORG>/flick) · [Trust model](https://github.com/<ORG>/flick/blob/<REVISION>/docs/security.md) · [Run a relay](https://github.com/<ORG>/flick/blob/<REVISION>/docs/run-your-own-relayer.md)
