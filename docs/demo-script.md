# Flick in 90 seconds

**Show a contributor receiving a tip, getting paid again in chat and requesting payment for their next project.** Keep the network name visible throughout. Use Onyx for rehearsal. Label the recorded network even if the final deployment is on another network.

## Recording setup

- A is a funded demo sender using Adena on desktop. B uses a separate browser profile without Adena. B creates a fresh wallet off camera after A sends the link. Show only its public address and zero balance. Keep all setup and recovery screens out of the recording.
- Use two team-controlled Discord accounts. B should have no receiving address registered for this demo realm. Verify that the relay and chat service are live. Rehearse the first link with a different account.
- Use 1080p and English captions. Keep the amounts, address suffix and network legible. Frame the app content only. Keep claim URLs, QR codes, chat confirmation links, clipboard history, personal details and wallet setup screens out of the recording. Share the private link off camera.
- Record actual confirmations. Trim idle time and mark cuts. If a relay is unavailable, postpone the zero-gas shot. A manual claim requires the recipient to pay gas.

## Main cut

| Time | What viewers see | Voice-over |
| --- | --- | --- |
| 0:00–0:08 | Show Flick’s hero, then a teammate’s message saying “I fixed the bug!” | “Flick is the social payment layer for Gno.land. My teammate just fixed a bug. Let’s send them a tip.” |
| 0:08–0:21 | A picks 1 GNOT on `/send`. Show costs, **Create link** and Adena approval. Cut before the private link appears. | “They don’t have a wallet yet. I approve one GNOT plus the fees. Anyone with the link can claim, so I send it privately.” |
| 0:21–0:36 | After off-camera setup, show B’s **0 GNOT** and address suffix. B pastes the address on their phone, checks it and presses **Claim 1 GNOT**. | “Now they set up a wallet. It starts at zero. They paste the address, the browser signs the destination and a relay pays the network gas.” |
| 0:36–0:48 | Show the successful `Claimed` event and the same address with **1 GNOT**. Match the hash to the public receipt. | “The contract checks the signature. The full GNOT arrived. The relay collected the separate fee I provided. Flick takes no commission.” |
| 0:48–1:05 | A enters `/flick @friend 0.5` in Discord and approves in Adena. B presses **Claim** and confirms the receiving address. | “On Discord I can tag my teammate. On Telegram I can reply to a message. The bot confirms their first receiving address for that chat account.” |
| 1:05–1:13 | A sends 0.2 GNOT to the same Discord user. Show the direct payment and the resulting **1.7 GNOT** balance. | “Next time, the payment goes straight to their wallet. No second claim.” |
| 1:13–1:24 | B creates a 1 GNOT request on `/request`. A opens it and approves. Cut to the payment confirmation on B’s device. | “For their next project, they set the price and send me a payment request. They can see when I’ve paid.” |
| 1:24–1:30 | End card with Flick’s public app and read-only receipt link. | “Pay friends. Tip creators. Get paid. Bring Flick to your community.” |

## Capture a shareable receipt

From `web/`, use the deployment configuration for the recorded chain. The relay response includes `height` and `txHash`. Use the public hash and public team address only. The script reads the block and its results without signing.

```sh
FLICK_CONFIG=public/config.onyx.json node scripts/capture-claim.mjs "$HEIGHT" "$TX_HASH" "$DEMO_RECIPIENT"
```

The script matches the transaction digest to the block, then checks the deployment and successful link claim at the same index. Copy only the generated `demoClaim` property into that network’s config. The home page shows a recorded snapshot, with a link to the configured explorer or the public block results. Test the link on a separate device. Use a verified HTTPS `explorerTxUrl` template containing `{hash}` if the node does not serve browser-friendly results. Do not publish a private RPC address. If needed, use `FLICK_RPC` locally during capture.

Only add `"startBalance": "0"` inside `demoClaim` after independently documenting the opening balance. A claim event cannot supply this field. Until a receipt is available, omit `demoClaim` to keep the button hidden. Never reuse the development recording on a public network. Rebuild and open `/?demo=claim` in a signed-out browser. Repeat with the mainnet config after a separate team claim.

## Verify before publication

Match the transaction hash to the successful `ClaimLink` call on the displayed network and realm. Check the `Claimed` event for `id`, `to`, `amount` (1,000,000 ugnot) and `relayer`. Verify the relay submitted the transaction. The recording of the earlier balance supports the zero-start claim. The event alone cannot show it. A closed envelope can also mean cancellation or refund.

Test the public transaction URL in a signed-out browser. If the explorer omits events, include a read-only record of the transaction result and its hash alongside the video. Never publish the private claim link. Label team test activity as a demo. If the follow-up chat payment waits due to a limit, show the real outcome or record another take once eligible.

## Optional clips for questions

- **Telegram** — Start the bot privately, then reply to a group message with `/flick 0.2`. Show the private wallet confirmation prompt.
- **Cancellation** — A opens `/mine` and cancels a separate unclaimed 0.3 GNOT transfer. Show the returned amount and relay fee. After expiry, anyone can submit a refund, including the keeper.
- **Gno internals** — Open the realm page and its live numbers. Show [link verification](../realm/link.gno) and the [trust model](security.md) for chat bindings.
