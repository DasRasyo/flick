# Flick

**The social payment layer for Gno.land.**

[**Open Flick on Mainnet**](https://flick.conqueror.dev/) · [**Try the Onyx testnet**](https://flick-onyx.conqueror.dev/) · [Watch the Onyx demo (3:40)](https://youtu.be/1OnR4pGwnII) · [Run locally](#try-it-locally) · [Architecture](docs/architecture.md)

Tip a creator on Telegram, reward a contributor on Discord or pay a friend with a private link. To get paid, set an amount and share a payment request.

A username, a message or a private link is all it takes to get started. Your friends don’t even need a wallet yet. They choose a receiving address when they claim. The sender covers a separate relay fee so the recipient can receive the full amount without paying gas. Flick takes no commission.

[Built on Gno.land](https://gno.land/) · [Third-party credits](THIRD_PARTY_NOTICES.md)

## Deployments

Flick is live on both networks. **Mainnet uses real GNOT.** To follow the demo with test GNOT, open the Onyx app and select Onyx in Adena on your computer.

| Network | Web app | Realm | Telegram | Discord |
| --- | --- | --- | --- | --- |
| Mainnet (`gnoland-1`) | [Open Mainnet](https://flick.conqueror.dev/) | [Mainnet realm](https://gno.land/r/g1m9trj8c4uh0x2nqacdnsqjja73vzma23z9g9ku/flick) | [@FlickGNOTBot](https://t.me/FlickGNOTBot) | [Add Mainnet bot](https://discord.com/oauth2/authorize?client_id=1582359367963902056&scope=bot+applications.commands&permissions=19520) |
| Onyx testnet (`onyx-1`) | [Open Onyx](https://flick-onyx.conqueror.dev/) | [Onyx realm](https://onyx.testnets.gno.land/r/g1m9trj8c4uh0x2nqacdnsqjja73vzma23z9g9ku/flick) | [@FlickOnyxBot](https://t.me/FlickOnyxBot) | [Add Onyx bot](https://discord.com/oauth2/authorize?client_id=1581708504949985342&permissions=85056&integration_type=0&scope=bot%20applications.commands) |

**Follow the demo without a wallet.** In the [Onyx video](https://youtu.be/1OnR4pGwnII), two demo accounts show how a first payment works. The realm [held 50 test GNOT](https://rpc.onyx-1.gno.aviaone.com/tx?hash=0xe6c6b268851e9ae811cfd13227434e358f7cd124f51ee04add041c35f1cb8a38) until Alex [linked a wallet and received all 50](https://rpc.onyx-1.gno.aviaone.com/tx?hash=0xf7836078845fe54e6b4b11f276bd7cdc06558316b3f6b1897d3ed3bcf16205d4). The [next 5 test GNOT](https://rpc.onyx-1.gno.aviaone.com/tx?hash=0xfde26b161ec7b90949728f72e476966fb8940e679c394d12b6110fd4e1f1f805) went straight to the same address.

![Flick: send GNOT by link or by tagging someone on Discord or Telegram](web/public/og.png)

**Start with the code** · [Link claims](realm/link.gno) · [Handle delivery](realm/handle.gno) · [Refunds](realm/refund.gno) · [Storage](realm/store.gno) · [Realm page](realm/render.gno) · [Threat model](docs/security.md)

## Why

You can send GNOT before you know the recipient’s address. They choose where to receive it.

- **Link:** lock GNOT in an envelope and share a link (chat, email, QR). Whoever opens it picks an address and claims it. A relay pays the gas to claim the link and receives the relay fee provided by the sender.
- **Discord / Telegram:** Use `/flick @sam 5` on Discord or reply to Sam’s message with `/flick 5` on Telegram. Approve the transfer in Adena. If Sam has linked a wallet and the amount fits within their daily limit, the GNOT arrives immediately. Otherwise, the transfer waits until Sam links a wallet or the limit resets.
- **Pay me:** share a link asking for an amount, and see when it's paid.

**Adding Flick to Telegram.** Add the bot as a regular member. No admin rights are needed. Telegram sends group messages to Flick so it can identify the person you reply to. Flick ignores unrelated messages and does not store them. Group admins can check message access in the member list. Self-hosting? Follow the [Telegram setup guide](server/README.md#telegram).

If both bots are in a Telegram group, reply with `/flick@FlickOnyxBot 5` for test GNOT or `/flick@FlickGNOTBot 5` for real GNOT. Check the recipient, amount and network before approving.

If Flick can’t identify the recipient, reply to a **new message** they sent after Flick joined. Alternatively, ask them to send `/stats@FlickOnyxBot` on Onyx or `/stats@FlickGNOTBot` on Mainnet and reply to **their command** with the corresponding payment command.

If you type `1.000` or `1,000`, Flick asks which amount you mean. You can review the choice before signing.

**Flick charges no platform commission.** The recipient gets the full amount. Flick estimates gas and storage costs before signing and shows any relay fee separately. If a preview is unavailable, retry or review the fees in Adena. A direct chat delivery returns the relay fee to the sender.

## How it's safe

- **Keep claim links private.** Anyone with the complete link can choose where to receive the GNOT. Until it is claimed, the sender can cancel it. Chat sends rely on the bot to establish the first receiving address.
- **The relay and admin cannot choose where a signed link pays out.** The relay can only submit what the realm already pins down (a claim signed by the link key, a delivery to the bound address, a refund to the sender); the admin can pause new deposits, manage attesters and tune limits below hard-coded maximums, but can never pause claims, cancels or refunds. Changing the daily limits can delay delivery to recently linked accounts.
- **The bot's attester key is capped on-chain and revocable.** It can only link a chat account that has no receiving address yet. If stolen, what it can route is capped by default at 500 links per attester per 24-hour window, 1,000 GNOT/day per new link for the first seven days and 1,000 GNOT/day of previously waiting GNOT (hard maximums 2,000 / 10,000 / 10,000); the admin removes it in one transaction and revokes its recent links.

The project has been reviewed internally. It has not had an independent professional audit. See the threat model in [`docs/security.md`](docs/security.md).

## Repository

| Path | What |
| --- | --- |
| [`realm/`](realm) | The Gno realm (interrealm v2) and its tests |
| [`web/`](web) | Static web app (Vite + TypeScript), Adena wallet |
| [`server/`](server) | Relay, keeper, bot core, Discord and Telegram adapters (Node + TypeScript) |
| [`scripts/`](scripts) | Local chain, measurements, deploy/status/setup |
| [`docs/`](docs) | [Architecture](docs/architecture.md), [interface contract](docs/api.md), [security](docs/security.md), [run your own relay](docs/run-your-own-relayer.md), [runbook](docs/RUNBOOK.md), [design decisions](docs/decisions.md), [verified assumptions](docs/verified-assumptions.md) |

For a public deployment, use the [separate signer and operator checklist](docs/operations.md). Run `scripts/review.sh` for the internal automated checks.

## Try it locally

Install Go 1.25+, Node 22 and Git. After setup, you can [verify the full stack](#verify-the-full-stack).

```bash
# 1. Gno toolchain pinned to the chain version (skip if ~/go/bin/gnokey is already v1.8.0)
git clone --branch v1.8.0 --depth 1 https://github.com/gnolang/gno ~/gno-v1.8.0
(cd ~/gno-v1.8.0 && make install)          # gno, gnokey, gnodev → ~/go/bin

# 2. Realm tests
scripts/test-realm.sh -v

# 3. Terminal 1: local chain with the realm and funded dev keys (stays in the foreground)
scripts/dev-chain.sh                       # RPC :26657, gnoweb http://127.0.0.1:8888/r/test/flick; extra args go to gnodev (e.g. -node-rpc-listener 127.0.0.1:28660 -web-listener 127.0.0.1:8992)

# 4. Terminal 2: attester + server (:8787) + web app (http://127.0.0.1:5173)
scripts/dev-all.sh                         # writes server/.env for the dev chain on first run

# Optional, on a FRESH chain: run every flow and print gas and storage per call
scripts/measure.sh
```

To inspect a receipt without connecting a wallet, open `http://127.0.0.1:5173/?demo=claim` with the default local configuration. It shows a recorded claim from a temporary development chain. The recipient started with zero GNOT and received 1.5 GNOT. To use your own receipt, follow the [claim verification guide](docs/operations.md#verify-and-publish-a-claim-receipt).

Other ports (e.g. something already on 26657/8787/5173): `dev-all.sh` uses fixed ports, so start the parts yourself: `FLICK_RPC=http://127.0.0.1:28660 scripts/dev-setup.sh`; write `server/.env` like `dev-all.sh` does with `PORT`, `RPC_URL`, `GNOWEB_URL` and `WEB_URL` changed, then `cd server && npm run dev`; copy `web/public/config.json` outside the repo with your `rpcUrl`/`serverUrl`/`gnowebUrl` and run `cd web && FLICK_CONFIG=/abs/path/config.json npm run dev -- --port 5200 --strictPort`. gnokey and gno are in `~/go/bin` after `make install`; add it to `PATH` for the `gnokey` commands in the docs.

To use the app locally with Adena, add a custom network (chain id `dev`, RPC `http://127.0.0.1:26657`) and import the public gnodev `test1` mnemonic from `scripts/dev-chain.sh` (local test GNOT only).

## Verify the full stack

From the project root, with the Gno tools above and a local Chromium or Chrome installation, run

```bash
scripts/test-realm.sh -v
scripts/test-deploy.sh
(cd server && npm ci && npm run typecheck && npm test)
(cd web && npm ci && npm test && npm run build)
scripts/test-stack.sh
```

With both dependency trees installed, `scripts/review.sh` runs the complete local checks, including the bot-to-web payment request tests.

Set `CHROME_PATH` to your browser executable if needed. The stack test starts a disposable chain, API, isolated signer and web app on loopback ports 29657, 18888, 18787 and 15173. It uses temporary accounts and no bot tokens. It runs server integration tests, signs local browser transactions with gnokey in place of Adena, and exercises UI states with mocked responses. CI runs realm tests, offline deployment checks, unit tests and builds. The full stack runs locally.

## Realm at a glance

| Call | Who | What |
| --- | --- | --- |
| `CreateLink(pubKey, fee, expiryHours, memo)` + coins | sender | lock GNOT under a one-time link key |
| `ClaimLink(id, to, sig)` | anyone | pay a link envelope to the address the link key signed |
| `SendToHandle(handle, fee, expiryHours, intentId, memo)` + coins | sender | deliver to a bound handle, or wait for it |
| `Bind(handle, addr)` | attester | bind an unbound handle once and deliver what waits |
| `ClaimPending(handle, max)` | anyone | deliver more waiting envelopes to the bound address |
| `Rebind(handle, addr)` | bound address | move the binding |
| `Cancel(id)` / `Refund(id)` | sender / anyone after expiry | send it back |
| `Pay(to, ref)` + coins | payer | contribute to an open request |
| `PayIfUnchanged(to, ref, expectedTotal)` + coins | payer | settle a fixed request only if its recorded total still matches |

Costs measured on gnodev: ~300-450 bytes of storage deposit (~0.03-0.05 GNOT) per envelope, and ~8-17M gas per typical call (worst cases in [`docs/api.md`](docs/api.md)); the first write into each new storage bucket costs a one-time ~0.35-0.5 GNOT and envelope buckets recur for new ID ranges. The network fee is what the wallet attaches (gas wanted × gas price; tm2 charges the whole fee, not just the gas used). Details in [`docs/api.md`](docs/api.md).

## Run your own relay

Claims, deliveries and refunds are open to anyone, so funds stay claimable and refundable by any relay or keeper even if our server goes away. See [`docs/run-your-own-relayer.md`](docs/run-your-own-relayer.md).

## Roadmap

- **Mainnet operations.** Monitor relayer and attester balances, storage deposits and delivery times as more people link their accounts.
- **Flick Balance (planned for 2.0).** An optional GNOT balance shared across Discord and Telegram would let you set spending limits, confirm each tip in chat and withdraw available funds to your wallet at any time. We plan to test it on Onyx in a separate Gno realm before releasing it on mainnet.
- **X integration.** We’re exploring a way to tip the author of a helpful post. You could tag the Flick bot in a reply, enter an amount and confirm the tip from your Flick Balance.
- **Group gifts.** Explore ways for several people to contribute to a single gift.

## License

Flick's original source in this repository is available under [Apache-2.0](LICENSE).
Code published for execution on Gno.land is also subject to the [network terms, section 5](https://github.com/gnolang/gno/blob/v1.8.0/TERMS.md).
See [third-party credits and license notices](THIRD_PARTY_NOTICES.md) for the software Flick uses and the attribution to preserve when deploying it.
