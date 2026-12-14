# Flick server

A Node 22 API for the web app and chat bots. Public deployments run a separate signer for new chat bindings.

- **Relayer** – `POST /relay/claim`: checks a link claim (ed25519 signature made in the
  browser with the link key) and submits `ClaimLink` only if the gas fee is covered by the
  link's relay fee. The recipient needs no GNOT; the relayer earns the relay fee. The server
  never sees the link secret. Hardened against DoS: the realm's own address is refused
  locally, refused simulations are cached per (id, to) for 5 minutes, one claim per link is
  in flight, and a full transaction queue answers 503 `busy`. A broadcast that may still land
  answers 503 `claim_pending` (re-check, don't resubmit).
- **Keeper** – every 5 minutes pages `OpenEnvelopes`, `Refund`s expired envelopes when the
  fee covers the gas, and calls `ClaimPending` (batches of 5, halved on out-of-gas) for
  handles that are already bound, including those waiting on the daily limit of new
  receiving addresses (retried every pass). Expired envelopes of a bound handle whose
  delivery is capped or unprofitable are refunded to the sender instead of waiting forever. Warns when a key's gas balance is low.
  Safe to run next to other keepers (a failing simulation is skipped and logged).
- **Bot core** – `/flick` intents (SQLite), confirmation polling via `IntentStatus` (late
  sends are still picked up for 24 h), announcements with on-chain proof links that are
  edited to "claimed ✓" / "cancelled" / "refunded" when the chain's events say so (or a
  neutral "no longer waiting" when they can't be read), Claim buttons,
  single-use links to set the receiving address and `POST /api/link` (`Bind` with the
  attester key), "you received" DMs, expiry nudges, `/request`, `/stats`.
- **Discord** (discord.js, no privileged intents) and **Telegram** (grammY) adapters, in
  English. Each starts only when its token is set; without tokens the HTTP API and
  keeper still run.

The interface contract is [`../docs/api.md`](../docs/api.md); details in
[`../docs/server.md`](../docs/server.md); deviations in [`NOTES.md`](NOTES.md).

## Requirements

- Node.js ≥ 22
- `gnokey` **v1.8.0** (`go install` from `github.com/gnolang/gno@v1.8.0/gno.land/cmd/gnokey`,
  or use the Docker image, which builds it)
- Two online keys, each with its own keybase and password on public networks. See [public setup](../docs/operations.md).
  - `relayer` – ClaimLink / ClaimPending / Refund
  - `attester` – Bind; the realm admin must run `AddAttester(<attester address>)`

## Local setup

```sh
npm install
cp .env.example .env      # then edit: CHAIN_ID, RPC_URL, REALM_PATH, GNOKEY_HOME/PASSWORD, BIND_SECRET, WEB_URL
npm run build
npm start                 # or: npm run dev
```

Create the keys (the server never asks for or stores mnemonics):

```sh
gnokey add relayer  -home /path/to/relayer
gnokey add attester -home /path/to/attester
```

`BIND_SECRET`: `openssl rand -hex 32`. Rotating it invalidates outstanding bind links only.

Onyx and mainnet first check isolated keybases and reject administrator keys. The private signer performs its own checks before listening.

Startup checks (the server exits with a clear log line instead of failing every claim later):
`GNOKEY_PATH` must be an executable gnokey binary (checked before listening). Once the HTTP
server listens, these run in the background: the node's chain id (RPC `status`) must equal
`CHAIN_ID` (a wrong one passes every dry run, then fails every broadcast), and each key the
server needs (the relayer; the attester only with a bot) must be in the keybase and sign a dry
run (`ClaimLink` on envelope 0, `-simulate only`, never broadcast) — a wrong `GNOKEY_PASSWORD`
exits with "gnokey cannot sign with this key". A mismatch, a wrong password, or (on `onyx-1` /
`gnoland-1`) a needed key missing from the keybase shuts the server down gracefully with exit
code 1. Anything inconclusive (chain unreachable or hanging, keybase locked by another gnokey or
unreadable, account not on chain yet) is logged and retried every 30 s. Telegram and Discord
start in the background too: if they are unreachable the log says `telegram start failed` /
`discord start failed` and the start is retried with backoff (15 s doubling up to 5 min) while
the API keeps working. `WEB_URL` and `RPC_URL` must not contain credentials, a query or a
fragment; they are normalized (lower-case scheme and host, default port such as `:443` dropped, no trailing slash). With `CHAIN_ID` `onyx-1` or `gnoland-1`
the config also requires an https, non-localhost `WEB_URL`, an explicit `RPC_URL`, the deployed `REALM_PATH`, and
non-empty `GNOKEY_PASSWORD` (and `BIND_SECRET` when a bot is enabled). Claim transactions that fail for any reason
other than a realm refusal are logged (`claim tx failed`, with gnokey's error line).

Reading the startup log (JSON lines on stdout/stderr; look at `msg`):

- Configuration errors stop the process before it listens, with one plain line `fatal: <reason>`
  (e.g. `fatal: WEB_URL must be https on gnoland-1`, `fatal: BIND_SECRET must be at least 32 bytes`).
- A healthy start logs `flick server listening`, then `discord ready` / `telegram ready` for each
  enabled bot and `startup checks passed (chain id, keys, signing)` (usually within a minute). The background checks and bot startups can finish in either order.
  Until that last line the password is not verified: a key whose account has never received GNOT
  can't be checked (`signing check inconclusive, retrying in 30 s`), so fund the keys first.
- Fatal background findings (`level: error`, followed by `shutting down` with `reason: fatal`):
  `CHAIN_ID does not match the chain at RPC_URL` (`network` is the node's chain id),
  `gnokey cannot sign with this key: check GNOKEY_PASSWORD (keybase password)`,
  `key not found in the keybase (check the key name and GNOKEY_HOME)` (public chains only).
- Retried, not fatal: `chain id check inconclusive`, `key lookup failed` (keybase unreadable or
  locked: check that uid 1000 owns it), `signing check inconclusive`, `startup chain check failed`.
  Advisory: `attester key is not registered in the realm (AddAttester)`, `gas balance low: fund this key`.

With Docker's `--restart unless-stopped`, a fatal exit restarts the container in a loop (`docker ps`
shows `Restarting`; the delay grows to one minute). Every run logs the Discord bot in again, and
Discord resets a token after 1000 logins a day, so stop the loop: `docker stop <name>`, then
`docker logs --tail 50 <name>` (read before `docker rm -f`, which deletes the logs), fix the env
file and recreate the container. Incident table: [`../docs/RUNBOOK.md`](../docs/RUNBOOK.md) section F.

### Discord

1. Create an application and bot at <https://discord.com/developers/applications>.
   No privileged intents are needed. Invite it with the `bot` and `applications.commands`
   scopes and the permissions *View Channels*, *Send Messages*, *Embed Links*,
   *Add Reactions* (permission integer `19520`). Put that invite URL in
   `DISCORD_INVITE_URL` so `/help` shows "Add Flick to your server".
2. Register the slash commands once (and after every command change) from a dev machine
   with the source checked out: `npm run discord:register` (it runs the TypeScript source
   with tsx, so it needs the dev dependencies; it is not available in the Docker image).
   It needs `DISCORD_TOKEN` and `DISCORD_APP_ID`. Global registration can take up to an
   hour to show up; for testing set `DISCORD_GUILD_ID=<your test server id>` to register in
   that one server instantly.

Usage: `/flick user amount [note]`, `@Flick @user 5 thanks` (the confirm link goes by DM and
the bot reacts ✉️), `/claim`, `/link`, `/request amount [note]`, `/stats`, `/help`. When added
to a server, the bot posts one intro in its system channel (if it may post there).

### Telegram

Create a bot with @BotFather and set `TELEGRAM_TOKEN`. For replies to ordinary group messages without admin rights, use `/setprivacy` in @BotFather, select your bot and choose **Disable**. This changes [group privacy](https://core.telegram.org/bots/features#privacy-mode) for the whole bot. Tell group owners before they add it. Telegram will deliver group conversations to the bot. Flick ignores unrelated group messages and does not store them.

For existing groups, remove the bot and add it back as a regular member after changing this setting. Check for **has access to messages** in the member list. To test without a payment, send a new message as yourself and reply to it with `/flick 1`. Flick should ask you to choose someone else. Then reply to another member’s new message and check the recipient in the private prompt without signing.

In a group, reply to someone's message with `/flick 5 thanks` (replies to channel posts,
anonymous admins, Telegram service messages and bots are refused): the confirm link goes to
the private chat and the command gets a ✍ reaction (a short "I sent you a private message"
line where reactions are turned off, or an "Open Flick" button if the user never started the
bot). If Flick can’t identify the recipient, it starts no payment. Try a new message or reply to the recipient’s own `/stats` command. Usage errors also go to the private chat. Each sender may have at most 5 unconfirmed sends open. `/claim` and
`/link` work in the private chat (in a group they answer with an "Open Flick" deep link,
`t.me/<bot>?start=claim|link`); `/request 5 note` sends the link privately; `/stats` and
`/help` work anywhere; other text in the private chat gets a pointer to `/help`. When added to a group, the bot posts one intro. The command menu is
registered in English. Startup removes the old Telegram language override. Re-register Discord commands with `npm run discord:register` when upgrading.

## Running your own relayer

Anyone can relay: `ClaimLink`, `ClaimPending` and `Refund` are open to every caller, and the
caller earns the relay fee. To run only the relayer and keeper, leave `DISCORD_TOKEN`,
`TELEGRAM_TOKEN` and `BIND_SECRET` empty (it is only needed when a bot is enabled), point `REALM_PATH`/`RPC_URL`/`CHAIN_ID`
at the deployment, fund a `relayer` key, and start the server. The web app can be pointed at
any relayer URL. Your `attester` key is only useful if the realm admin registers it.

## Docker

Use [Compose](compose.yaml) and the [operations guide](../docs/operations.md) for public bots. This single-container example is for the local app or a standalone relay.

```sh
docker build -t flick-server .
docker run --env-file .env -e HOST=0.0.0.0 -p 127.0.0.1:8787:8787 \
  --stop-timeout 60 --log-opt max-size=10m --log-opt max-file=3 \
  -v /path/to/keybase:/keys -e GNOKEY_HOME=/keys \
  -v flick-data:/data flick-server
```

The image builds gnokey v1.8.0 from source in a separate stage (the build fails unless the
tag points at commit `fc79041f4cd1a7b3ed4b316dc5ac14162eb78730`) and runs as the
non-root `node` user. The keybase directory must be writable by uid 1000 (gnokey takes a
lock file). The image sets `HOST`, `GNOKEY_PATH` and `DB_PATH`; leave them out of `.env`.
The port is published on 127.0.0.1 only (put a TLS reverse proxy in front). On `SIGTERM`
the server closes within 50 s (then exits anyway), inside the 60 s `--stop-timeout`.

Behind a reverse proxy, set `TRUST_PROXY_HOPS` to the number of proxies in front of the
server (usually 1), so rate limits see the real client IP. Never set it higher than that.

## Tests

```sh
npm test            # unit tests (fakes, no network)
npm run test:it     # integration test against a running local gnodev (see below)
```

The integration test expects gnodev at `http://127.0.0.1:26657` (or `IT_RPC`) (chain id `dev`) with the
realm at `IT_REALM` (default `gno.land/r/test/flick`) and
the dev keybase in `../.devkeys` (keys alice, bob, relayer, attester; password
`devpassword`). It creates a link and a handle send as alice, relays the claim, binds the
handle to bob through `/api/link`, and runs a keeper pass. Override with `IT_RPC`,
`IT_CHAIN_ID`, `IT_REALM`, `IT_GNOKEY_HOME`, `IT_GNOKEY_PASSWORD`, `GNOKEY_PATH`.

## Security notes

- Keys stay in the gnokey keybase; the password goes to gnokey on stdin, never on the command
  line. gnokey runs with `execFile` (no shell) and a minimal environment.
- Every transaction is simulated first; nothing is broadcast if the simulation fails.
- Logs contain function names, tx hashes and error reasons; never keys, passwords, tokens,
  signatures, link secrets, or a handle together with an address.
- Bind tokens: HMAC-SHA256, 10 minutes, single-use (nonces stored in SQLite); a failed `Bind`
  gives the token back (after a realm refusal at most 3 times).
- Strict input validation (bech32 checksum, hex lengths, handle format) before any chain call;
  per-IP rate limits; CORS only for `WEB_ORIGIN`; security headers via helmet; 8 KB body limit.
- The RPC proxy handles realm reads, gas prices and receipt lookups for this realm. See [provider rotation](../docs/operations.md#switching-rpc-providers-on-the-server).
- Each process serializes its own gnokey work in a prioritized queue (Bind first, then the broadcast of
  user-facing relayer work whose simulation already ran, then new user-facing simulations,
  then keeper work); relayer work is refused with 503 `busy` when 20 jobs wait (Bind: 40).
- Every relayer broadcast (ClaimLink, ClaimPending, Refund) is checked first: the relay fees
  it earns must cover simulated gas × 1.05 at the chain gas price (409 `fee_too_low`). The
  broadcast uses gas-wanted = simulated × `GAS_MULTIPLIER` (default 1.15); if that fee is
  above the relay fees, gas-wanted is lowered to what they pay for (never below simulated ×
  1.05), so the relayer never pays more gas fee than it earns.
- `/api/health` caches key addresses and balances (no gnokey per call) and probes the chain
  at most every 10 s; it answers 503 with `ok:false` when a key holds less than
  `MIN_GAS_BALANCE_UGNOT`, when a key is missing or its balance unknown (the attester only
  when `BIND_SECRET` is set), or while the chain gas price is above
  `MAX_GAS_PRICE_UGNOT_PER_1000` (`gasPriceHigh`). It also reports `chain` (reachable) and `db`
  (SQLite accepts writes; `false` e.g. with the disk full), and lists unreadable balances under
  `balanceUnknown` instead of `lowGas` (a chain outage is not an unfunded key). An unfunded key makes claims answer 503
  `relay_unfunded`.
- Gas price clamp: the server pays at most `MAX_GAS_PRICE_UGNOT_PER_1000` ugnot per 1000 gas
  (default 15). Above it nothing is broadcast (logged; claims answer 503 `gas_price_high`,
  checked before the relay-fee check).
- SQLite: the server refuses to start on a damaged database file (`PRAGMA quick_check` at
  startup; restore the backup or move the file away — a missing file is recreated empty). A
  database that rejects writes (disk full) fails safe: `/api/link` answers 500 without a
  `Bind`, and `/api/health` reports `db:false`.
- Bind tokens are marked used before `Bind` is broadcast: if the server dies in between, that
  token is spent although nothing was bound; the user asks the bot for a fresh link. If the
  `Bind` did land, a retry for the same address answers 200 with `alreadyLinked: true`.
- User-facing errors never contain raw gnokey or RPC output (it can contain node URLs):
  known realm panics map to friendly sentences, everything else to a generic one.
- Bot output escapes all user-controlled text (Discord markdown/mentions, Telegram HTML);
  error messages never echo user input.
