# Account linking and internal release review

## Service boundaries

On Onyx and mainnet the API runs the chat bots, HTTP routes and relay. A second process owns the attester key and the budget database. It has no public port. The only shared mount is a private Unix socket, read-only from the API container. It accepts status reads and validated Discord or Telegram bindings for one configured chain and contract. Each process checks for a dedicated keybase on startup and rejects a current or pending administrator key. The relay also refuses an active attester address.

Keep the administrator and backup attester offline, in separate locations from the server. Neither belongs in a container, hosting account, chat, build directory or repository. A startup check on an online key cannot certify where its backups are stored. Use distinct passwords for each role. The signer trusts the API to establish chat identity. Isolation limits key exposure but cannot establish that every chat account represents a unique person.

## Primary and offline backup

Prepare a distinct primary and an independent offline backup for each network. Record their public addresses and network in the operator inventory. Keep both separate from the relayer and administrator. The backup has full binding authority once active. Keep it offline until a planned handover.

Once the realm is live, run the initial setup from the project root with the administrator. Set the variables to the network, deployer key name, two public addresses and HTTPS site URL.

```bash
scripts/setup.sh "$NETWORK" "$ADMIN_KEY" "$PRIMARY_ADDRESS" "$BACKUP_ADDRESS" "$WEB_URL"
```

The command submits separate transactions for missing registrations and a changed URL. It verifies both accounts with `IsAttester`. Check for two `active=true` results. An interrupted initial setup can be retried with the same inputs. Never rerun an old command containing a retired address because it would register that address again.

The window starts at `Config().deployedAt`. Each registration before hour 72 activates immediately. At or beyond hour 72, each new registration waits 48 hours from its own transaction. A pending registration appears in `Attesters()` with its `activeAt` timestamp. Setup reports pending status and exits unsuccessfully until both are active. Existing authorizations continue until removed. Review the registered addresses daily and investigate unexpected changes.

Only the primary needs the initial operating balance. Keep the backup offline and arrange gas funding before a [manual handover](RUNBOOK.md#switch-to-the-backup). The signer never switches automatically.

## Public deployment

Before deploying, run `scripts/check-network.sh onyx` or `scripts/check-network.sh mainnet` twice, a few blocks apart. The read-only check uses the same RPC settings as deployment, including `FLICK_RPC`. It checks the chain ID, synchronization flag, positive block height and a five-minute block time tolerance against the operator clock. This tolerance is a local diagnostic. Verify that the height advances. A single healthy response cannot establish availability across all nodes or package approval. See the [official network list](https://docs.gno.land/resources/gnoland-networks/).

Use a separate server directory and Compose project per network. Start with Onyx. Keep local development keys out of those directories. In `server/` prepare these paths outside Git and Docker build inputs.

| Path | Contents |
| --- | --- |
| `keybases/relayer/` | Only the funded relayer key |
| `keybases/attester/` | Only the funded attester registered by the offline administrator |
| `.env.api` | Shared settings below, API password, bot credentials, alert destination, bind secret |
| `.env.signer` | Shared settings below, signer password and Turnstile secret |

Both files need `CHAIN_ID`, `REALM_PATH`, `RPC_URL`, `WEB_URL`, `TURNSTILE_ORIGIN` and `TURNSTILE_SITE_KEY`. Use HTTPS and the deployed realm. `WEB_URL` is the app. `TURNSTILE_ORIGIN` is the separate API origin, matching the web build’s `serverUrl` origin. Keep the original Host header when forwarding to the API. Set up a [Managed Turnstile widget](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/widget-configurations/) for the **API hostname**. The isolated frame loads the provider only for a new link. The wallet page accepts messages only from its own verification frame and sends it no link secret or address. The signer [checks the proof](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/) with Cloudflare, including hostname and action `flick_link`.

In `.env.api` set the relayer’s `GNOKEY_PASSWORD`, `RELAYER_KEY`, a random `BIND_SECRET` of at least 32 bytes, the bot credentials and `BIND_ALERT_TO`. Use `telegram:<numeric user ID>` or `discord:<numeric user ID>` for an operator who can receive private messages from the corresponding enabled bot. Start that private chat first. Set `TRUST_PROXY_HOPS` to the exact number of trusted reverse proxies and restrict direct access to the API. With one Caddy proxy this is 1. Do not put the Turnstile secret here.

In `.env.signer` set the attester’s own `GNOKEY_PASSWORD`, `ATTESTER_KEY` and `TURNSTILE_SECRET_KEY`. Omit bot credentials and `BIND_SECRET`. The signer verifies its network, registration and ability to sign before listening. Fund and register the key first. Compose sets the socket and database paths. Outside Compose use the same absolute `ATTESTER_SOCKET` for both services, separate writable databases and isolated keybase mounts.

Restrict the environment files to the operator and the keybase directories to the container user (uid 1000). Start from `server/` with `docker compose -p flick-onyx up -d --build`. For the separate mainnet directory use `FLICK_PORT=8788 docker compose -p flick-mainnet up -d --build`. Default API port is 8787 on loopback. Use the same project and port settings on subsequent invocations. After changes recreate the affected containers. Preserve both named data volumes. Monitor HTTPS `/api/health` from outside this host, since a stopped API cannot deliver its own warnings.

## User experience and starting thresholds

- A new link uses Turnstile with interaction-only appearance. Most users can proceed with the original button. A provider interruption stops new links. Repeat confirmations for an already linked address are still recognized.
- Only valid social link requests enter the distinct-account count. The starting limits are five accounts per IP and three per wallet over ten minutes. Further accounts receive a six-digit private code. Repeated visits by the same account do not increase the count. API settings are `BIND_IP_ACCOUNTS` and `BIND_WALLET_ACCOUNTS`. The separate HTTP rate limit still applies to every request, including retries.
- Codes expire after three minutes or at link expiry, whichever comes first. They are tied to the account, link, IP and address. Delivery is limited to one per account per minute. Five incorrect entries invalidate a code. A restart discards pending codes. Activity records use keyed hashes and are pruned after ten minutes. Do not enable request-body logging.
- The operator receives a traffic notice at most once per ten minutes per API process. No address, chat ID or code is included.
- The signer checks the attester balance every 30 seconds and around each submission. A drop of at least 2 GNOT from the peak within ten minutes pauses new bindings for 15 minutes. Below 1 GNOT they stay paused until replenished. Unknown balance blocks new bindings. Configure `BIND_DROP_UGNOT` and `BIND_RESERVE_UGNOT` on the signer. These are starting values for the 10 GNOT Onyx trial. A burst of genuine first-time users can also trigger the pause. Review the actual costs before changing the values.
- Pause state and balance samples persist across restarts. The API retries an undelivered state notification after a minute while that state persists. Check `linking` on `/api/health` for `ready`, `rapid_drop`, `low_balance`, `unavailable` or `not_configured`. A pause marks health degraded. Claims, refunds and existing bindings stay available. An operator can keep linking paused by stopping just the signer.

## Switching RPC providers on the server

From the repository root on the Onyx host, run these commands before starting Compose. The first command creates the local list once and preserves any existing edits. The check uses Bash, curl and jq. It only reads block status.

```sh
scripts/onyx-rpc.sh init
scripts/onyx-rpc.sh check
scripts/onyx-rpc.sh list
```

To add a provider while running, replace the example URL below with a working public Onyx RPC. The helper checks the chain, synchronization and time before appending a new address. Edit the text file directly to remove a provider or change its priority. Keep one HTTPS URL per line, preferred provider first, with no credentials, query strings or fragments.

```sh
scripts/onyx-rpc.sh add https://rpc.example.org
nano server/rpc/onyx-1.txt
docker compose -f server/compose.yaml -p flick-onyx logs --tail 30 api signer
```

Both services mount the directory read-only. They check for changes every five seconds and log `RPC list active` with the number of entries after a candidate passes a status check. An unreadable, malformed or entirely unavailable replacement leaves the current list running. Fix the file before restarting. A process starting with a bad list refuses to start. Without a file at startup it uses the single `RPC_URL` setting. Keep that setting valid in both environments. Live files are excluded from Git and Docker builds. For mainnet, use a separate `server/rpc/gnoland-1.txt` with mainnet providers only.

The first responsive node on the expected chain wins. Nodes must be synchronized and their latest block must be no older than 60 seconds and no more than 30 seconds ahead. The client checks health on demand, shares checks for ten seconds and retries a failed provider after 30 seconds. Explicit block height requests always refresh. Reads have a shared ten-second deadline by default. A dry run can change providers after a transport failure. A broadcast is attempted once. If the response is lost, a hash can be used to verify matching receipt events. Without confirmation, check the chain before attempting another payment.

For the web app set `rpcProxy` to `true` as in the Onyx example. Keep `RPC_PROXY_ENABLED=true` on the API. Website reads and transaction lookups use the active server list without a frontend rebuild. This requires an available API. Adena controls its own network for signing and sending. Its network settings and the operator's deployment CLI (`FLICK_RPC`) stay independent of this file.

## Tracking operating costs on Onyx

Record the relayer and active attester balances at the start and end of the same test period, along with top-ups, withdrawals and successful deliveries. Use `relayerBalance` and `attesterBalance` from `/api/health` in ugnot. Check that both readings refer to the same addresses. Start a new period after a signer change.

For each wallet, net spend equals opening balance plus top-ups minus withdrawals minus closing balance. This already reflects relay fees received. Track hosting and other off-chain costs separately. A testnet balance change measures token use and cannot establish mainnet profitability.

## Internal review before each release

1. Run `scripts/review.sh` in a clean checkout with dependencies installed. Record the revision, environment, outcome and any exceptions. The tests exercise expected controls using local fixtures, a disposable chain and a mocked Cloudflare response.
2. Confirm [MFA for privileged accounts](https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html) on the hosting control panel, server administration, source repository, DNS, Cloudflare and bot owner accounts. Prefer passkeys or hardware keys where available. Verify backup access and keep recovery codes offline. Record confirmation only, never the codes.
3. On Onyx, check the live widget, a normal link and a private-code link on mobile and desktop. Verify direct messages reach the intended operator, review proxy IP handling, and check that a controlled signer pause leaves existing users able to receive. Confirm recovery and compare observed cost to the thresholds.
4. Rehearse [key rotation and emergency response](RUNBOOK.md#c-attester-key-leaked-assume-the-whole-server-is-compromised) using test identities. Review operator access at every release and after personnel changes. Follow [secret rotation and revocation guidance](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html). Revoke suspected compromised credentials immediately.
5. Record manual steps separately from automated results. This is an internal review. No independent audit has been performed.

## Local review record, 13 December 2026

Both builds and the local test suites passed with 32 realm tests, 531 server unit tests, 205 web unit tests, 11 integration tests, 15 local-chain browser checks and 338 browser checks with simulated responses. The 11 integration tests ran separately on gnodev. The realm also passed `gno lint`. Both Go helpers passed `go vet` using the local Gno 1.8.0 checkout for the fixture generator. Regenerated test signatures matched the checked-in fixtures.

The RPC update tested provider outages, stale blocks, wrong chain IDs, list changes during operation, receipt matching and lost broadcast responses. The integration suite checks that the event scanner reads a fresh block height immediately after settlement. The local-chain browser tests used the read proxy.

The eighth pass checked a gas price refresh during simulation, failed Discord direct messages, claim retries, historical receipts, mobile layout, countdown cleanup and numeric ID boundaries. The final change to the Go fixture generator was tested separately with missing, interrupted and valid input.

The Discord mention command now requires the bot mention at the start of the message. The seventh pass covered the first bot lookup when a transfer closes between reads, missing block heights and a busy event history. Queue checks distinguish missing responses from a verified zero balance. Browser checks covered changes to a chat recipient’s address before approval and the second contribution to an open request. This review used local fixtures and a disposable chain.

The sixth pass covered lost wallet replies, concurrent payments and failed reads before signing. Payment status retries made no additional wallet call. The API reports `remaining: null` when the queue cannot be read. Tests cover missing delivery counts, contradictory receipts and cancellations during delivery. A mixed settlement test tracked 21 sends totaling 231 GNOT plus relay fees through cancellations, refunds, binding, an address change and two delivery batches.

The fifth pass checked a binding and a new send in the same block, cancellation during binding and a new send replacing a paid envelope. The isolated backup signer reported a 0.4 GNOT payout from a `Bound` receipt. The browser recovered a link after a lost reply with one wallet approval. The tests check receipt matching for wallet claims, cancellations and address changes. Uncaught page errors fail the mocked browser run. The review script also checks 5,801 links through the bot and the web payment parser.

Deploy the realm, API, signer and web app together. The binding record now stores the last envelope ID at binding time. Start a fresh local test chain for this release or migrate older five-field records before using them. The API expects the new `Bound` payout fields. An older receipt can leave a delivery unreported.

The fourth pass checked concurrent expiry and confirmation, delayed chat edits, multiple Telegram message copies and the refund boundary. Browser checks covered Back and Forward between two different Flicks, form changes and disconnects during the final wallet read, a late gas price change, and a receipt for a different recipient. Storage tests covered rejection with 200 links already saved. Scripts compare 66,551 memo inputs and 280 handle inputs between bot and browser in addition to the amount checks. The input comparisons are separate from the totals above.

The third pass checked the payer and exact increase on shared requests, a missing receipt followed by a read-only retry, five simultaneous Telegram confirmations, their original deadlines and recovery after a storage read failed. The saved-link list checks nearby rows as they scroll into view. The amount comparison in `scripts/review.sh` and CI exercises 21,728 inputs separately from the test totals above.

The second pass covered interrupted HTTP responses, missing receipts and sender acknowledgements, unavailable block data, chat adapter downtime, browser storage failures and a wallet response arriving after a link was forgotten. The claim page kept both submission paths locked during the simulated outage. When reads resumed, the status check recovered the envelope without sending again.

The source archive was unpacked to a separate directory. The server and the web app for both Onyx and mainnet built using the locally installed dependencies, a test deployer address and example API domains. Both builds passed the distribution checks. This tests packaging only. The archive also passed the realm and offline deployment tests.

A new recipient with zero initial balance received 1.5 GNOT. The receipt matched the transfer. A separate 0.7 GNOT fixed payment settled, and the chain rejected a simulation by a second wallet with the earlier total. The web app and realm must ship together because the fixed payment flow calls `PayIfUnchanged`. A rejected transaction may still incur a network fee.

Other checks covered 501 pending requests, 501 expired requests, announcements when one adapter is offline, a recipient change while a claim is pending, setting changes before signing, leaving a page before wallet approval and forgetting saved links. The GPAS tests covered missing, invalid and changing status responses. The local package simulation used 88,316,319 gas and 116,305 bytes of storage. The test cancelled before broadcast.

Live Adena, Discord, Telegram, Cloudflare, Docker and public deployments still require operator checks. This review used disposable local accounts and simulated integrations.

## Local review record, 12 December 2026

A recipient created outside the funded genesis set started at zero and received 1.5 GNOT through the local relay. The recorded claim was matched to the transaction hash, block, recipient, amount and envelope. See the [receipt capture procedure](demo-script.md#capture-a-shareable-receipt) before each public release.

The working tree passed 27 realm tests, offline deploy and setup checks, 473 server unit tests, 178 web unit tests, both builds and 11 integration tests on a temporary dev chain. Browser checks passed in 14 local-chain checks and 269 checks using simulated responses. The setup script registered two test addresses and verified them on a second run. After the primary was revoked, the pre-authorized backup used a separate keybase and a private socket to link a disposable account. A same-address retry succeeded without a second binding.

The browser exercised the API’s verification frame with a simulated provider response. Server tests used simulated Siteverify results and private messages. The normal path needed no second click. The extra check kept the address and consent when a user corrected a mistyped code. The budget tests included a rapid drop, a restart, automatic recovery, an unreadable balance and a low reserve.

The Compose file was parsed locally. Docker containers, real Telegram and Discord deliveries, live Cloudflare verification, operator MFA and public deployment remain unverified. An operator should record those outcomes separately using the checklist above.
