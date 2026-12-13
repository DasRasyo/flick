# Flick runbook

Keep the admin and backup attester offline. The API keybase contains the relayer. Only the separate signer has the attester key. Use the [operator checklist](operations.md) for configuration, monitoring and MFA.

- Approval status: `https://gpas.gno.land/?path=gno.land/r/<DEPLOYER>/flick` (Onyx: `https://gpas.onyx.testnets.gno.land/?path=…`)
- Health: `https://api.<DOMAIN>/api/health`
- Realm page: `https://gno.land/r/<DEPLOYER>/flick`
- Settings: `gnokey query vm/qeval -data "gno.land/r/<DEPLOYER>/flick.Config()" -remote https://rpc.gno.land:443`

## A. Package not approved in time

1. Check GPAS and `scripts/status.sh "$NETWORK" "$DEPLOYER_ADDRESS"`. Leave a parked package in the queue while it awaits review. If the team reports a failure or rejection, read the reason and fix it first. Only an intentional replacement of the parked code should be confirmed with `replace`. New deployments use `deploy`. The script stops if package status is unavailable or changes before broadcast.
2. Keep the deployer funded through activation. The latest local simulation estimated a storage deposit of 11.6305 GNOT and 11.7305 GNOT including gas. Verify the target network simulation before confirming.
3. If review is delayed, prepare the public package path, transaction hash and GPAS link for the organizers. Mark a pending deployment accurately on DoraHacks. A planned path does not satisfy the [mainnet requirement](https://teapaw.org/_gnoland/article/2131425976332730521). Once live, put the gnoweb URL and realm path on the first two lines of the build details and verify the saved entry.

## B. Relay or attester out of gas money

Symptoms: `/api/health` returns 503, claims answer `relay_unfunded`, binding fails. Funds are safe: claims, cancels and refunds still work directly (desktop users can submit a claim themselves with Adena).

1. Send 2 GNOT from the deployer's offline wallet (or any funded wallet): `gnokey maketx send -to <relayer|attester g1> -send 2000000ugnot -gas-fee 10000ugnot -gas-wanted 2000000 -chainid gnoland-1 -remote https://rpc.gno.land:443 -broadcast <wallet>`
2. Check that `/api/health` is ok again (cached ~10 s).
3. If claims fail with `fee_too_low` (gas price went up): new links already carry a higher relay fee while gas is expensive ([decision 33](decisions.md)); `SetLimit min_fee <higher ugnot>` raises the floor for new links and bot sends. Existing ones can be claimed by the user directly or wait for a lower price.
4. If claims return 503 `gas_price_high` and `/api/health` shows `gasPriceHigh: true`, compare the gas price with `MAX_GAS_PRICE_UGNOT_PER_1000`. The fixed default is 15 ugnot per 1,000 gas. Check for stale overrides in both `.env.api` and `.env.signer`. A change requires recreating the affected services and matching the web limit in `web/src/lib/gas.ts` before rebuilding the site.

## Switch to the backup

1. Check the network and compare `Attesters()` against the recorded public addresses. Verify `IsAttester` for the intended backup. If the primary might be compromised, follow section C immediately and use a clean host.
2. For planned maintenance, confirm the backup has gas above the configured reserve, stop the old signer and retire its authorization with `RemoveAttester`. Confirm the old address is inactive. Keep the API and relayer separate.
3. On the trusted signer, provision only the replacement key in its dedicated keybase. Update `ATTESTER_KEY` and the matching signer password in `.env.signer`. Recreate the signer. Verify the new attester address, balance and `linking` status on `/api/health` and test a new link with a team account.
4. The promoted backup now serves as primary. Register a fresh offline backup with `AddAttester`. Verify activation after the applicable delay. Update the operator inventory. Do not reuse a retired address.

## C. Attester key leaked (assume the whole server is compromised)

1. With the admin key: `RemoveAttester(<leaked g1>)`.
2. Stop the affected signer and isolate the affected host. Preserve logs and bring up a clean signer with a separate keybase and password on trusted infrastructure. Use the registered backup or allow the activation delay for a new attester. Verify its registration and balance before enabling new links.
3. Find `Bound` events from the leaked key in the last 7 days (block explorer / server logs) and call `RevokeBinding(handle)` for each confirmed incorrect link that is still eligible.
4. Rotate everything that was on the server: relayer key (move its GNOT out), `GNOKEY_PASSWORD`, `BIND_SECRET`, Discord token, Telegram token, Turnstile secret and operator access. Check MFA and operator alert delivery. Revocation cannot reverse completed transfers.
5. Tell users that senders can cancel waiting Flicks on /mine. Lower `binds_per_day` with `SetLimit` if needed. To lower `bind_daily_cap` or `binding_daily_cap` below the current `max_amount` (500 GNOT by default), first lower `max_amount` to at most the new cap. To raise them again, raise the daily caps first, then `max_amount`.

### Adjusting transfer limits after deployment

Read `Config()` before and after each admin `SetLimit` transaction. Values use ugnot (1 GNOT = 1,000,000 ugnot).

| Setting | Initial GNOT | Maximum GNOT |
| --- | ---: | ---: |
| `max_amount` per Flick | 500 | 5,000 |
| `max_pending_per_handle` for all waiting Flicks on one handle | 500 | 5,000 |
| `binding_daily_cap` for one newly linked handle | 1,000 | 10,000 |
| `bind_daily_cap` shared across handles for amounts waiting before linking | 1,000 | 10,000 |

Before raising `max_amount`, check both daily limits. Each must be at least as large as the proposed per-Flick limit. For example, a 5,000 GNOT Flick requires both `binding_daily_cap` and `bind_daily_cap` to be at least 5,000 GNOT. Raise `max_pending_per_handle` to 5,000 GNOT as well if an unlinked handle should be able to accept one such Flick into an empty queue.

The bot caches the configuration for up to 60 seconds. Reload the send page to see the new limit. A change above a hard maximum requires a new realm and a migration plan. Review the ceilings before mainnet deployment.

## D. Realm bug after deploy (the code is immutable)

1. If the bug is on the deposit side: `SetPaused(true)` immediately (stops CreateLink / SendToHandle / Pay / PayIfUnchanged; ClaimLink, ClaimPending, Bind, Rebind, Cancel and Refund keep working).
2. Announce: "cancel your open Flicks on /mine; expired ones are eligible for a refund." Keep the v1 site and a v1 server (keeper on) running until `Stats().open` reaches zero. The maximum 30-day expiry sets refund eligibility. Final settlement can take longer.
3. v2: fix, add a regression test, deploy to a new path (e.g. `gno.land/r/<DEPLOYER>/flick/v2`; `scripts/deploy.sh` needs a path parameter for that), register attesters within 72 h, rebuild the site for v2.
4. Old `/c#id.secret` links point to the domain: keep serving v1 for `/c` until v1 drains.
5. If the bug is in an exit path, the admin cannot move funds by design: pause, communicate, don't promote.

## E. Discord / Telegram limits or bans

- 429s: the libraries back off; reduce announcement edits if logs show sustained 429s.
- A server bans the bot. Private links still work on the web. For unlinked social recipients, use a supported chat where the bot is available or have the sender cancel from My Flicks.
- Token revoked: create a new bot, set the token, `npm run discord:register`, restart. Bindings use numeric platform ids, so they survive a bot change.
- Telegram 409 Conflict: two processes are polling the same token. Run one per token (use separate bots for Onyx and mainnet).

## F. Server won't start or keeps restarting

Each public process verifies its dedicated keybase and checks the administrator address before serving requests. The API runs further background checks. The signer has a separate startup check. Use the Compose project name for the affected network.

1. Check `docker compose -p flick-onyx ps` and `docker compose -p flick-onyx logs --tail 50 api signer`.
2. Stop a looping service and preserve logs. Check node availability, key roles and the two environment files separately.
3. Fix the configuration, then run `docker compose -p flick-onyx up -d --force-recreate`.
4. Healthy start: `flick server listening`, then `discord ready` / `telegram ready`, then `startup checks passed (chain id, keys, signing)`, and no `"level":"error"` lines.

| Log line | Meaning | Fix |
| --- | --- | --- |
| `fatal: WEB_URL must be https on …` / `… not localhost or a private address` / `… must not contain a query (?) or fragment (#)` / `… must not contain a user name or password` | Config refused before listening (public chains) | Set `WEB_URL` to the public https site URL, no `?`/`#`/credentials |
| `fatal: RPC_URL must be set explicitly on …` / `fatal: GNOKEY_PASSWORD must not be empty on …` / `fatal: BIND_SECRET must be set on … when a bot is enabled` / `fatal: BIND_SECRET must be at least 32 bytes` | Required setting missing | Fill it in (`openssl rand -hex 32` for `BIND_SECRET`) |
| other `fatal: …` (`missing required env`, `must be a non-negative integer`, `bad LOG_LEVEL`, …) | Typo in the env file | Fix the line (no quotes: `--env-file` keeps them) |
| `fatal: SQLite integrity check failed …` | Damaged database file | `docker stop`; copy the bad file out of the volume, restore the last backup (Routine) into `/data/flick.sqlite`, or move the file away to start empty (open bot requests are lost; on-chain funds are not) |
| `CHAIN_ID does not match the chain at RPC_URL` (`network` = the node's real chain id) | `CHAIN_ID` and `RPC_URL` name different networks | Make them match |
| `gnokey cannot sign with this key: check GNOKEY_PASSWORD (keybase password)` | Wrong password (or quoted / trailing space) | Correct `GNOKEY_PASSWORD` in the affected service’s environment file. Keep distinct passwords |
| `key not found in the keybase (check the key name and GNOKEY_HOME)` | Key name typo or wrong keybase mounted (fatal on `onyx-1`/`gnoland-1`, a warning elsewhere) | Compare `RELAYER_KEY`/`ATTESTER_KEY` with `gnokey list -home …`; check the `-v …:/keys` mount and `GNOKEY_HOME=/keys` |

Not fatal, retried every 30 s, but needs attention:

| Log line | Meaning | Fix |
| --- | --- | --- |
| `key lookup failed, retrying in 30 s` | Keybase unreadable or locked | `chown -R 1000:1000 /srv/flick-keys-<net>`; only one process per keybase |
| `signing check inconclusive, retrying in 30 s` | Chain unreachable, or the key's account has never received GNOT (the password is **not** verified yet) | Fund the key; check `RPC_URL` |
| `chain id check inconclusive, retrying in 30 s` / `startup chain check failed` | RPC down or slow (or `REALM_PATH` wrong) | `curl -s <RPC_URL>/status`; check `REALM_PATH` |
| `attester key is not registered in the realm (AddAttester)` | Attester not added | `AddAttester` with the admin key (2-day delay after the first 72 h) |
| `gas balance low: fund this key` | Below `MIN_GAS_BALANCE_UGNOT` | Section B |
| `discord start failed` / `telegram start failed` (`retryInSec`) | Bot can't connect or token refused; retried 15 s → 5 min, the API keeps working | Check the token; Telegram 409: same token running elsewhere (E) |

## Routine

- Daily: check `/api/health`, relayer and attester balances, gpas status (until live) and all active or pending addresses in `Attesters()` against the operator inventory.
- Weekly, review `Stats()` and server error logs. Back up both SQLite volumes with the online backup API because the databases run in WAL mode. From `server/`, use the deployed Compose project name and the same environment as startup. Store the snapshots in a private backup directory and verify restoration separately.

```bash
(
  set -eu
  umask 077
  export FLICK_PORT=8788
  dest=$(mktemp -d "$HOME/flick-backup.XXXXXX")
  for service in api signer; do
    docker compose -p flick-mainnet exec -T "$service" node -e 'const db = require("better-sqlite3")(process.env.DB_PATH, {readonly:true}); db.backup("/data/backup.sqlite").then(() => db.close()).catch(err => { console.error(err.message); process.exitCode = 1 })'
    docker compose -p flick-mainnet cp "$service:/data/backup.sqlite" "$dest/$service.sqlite"
  done
  printf '%s\n' "$dest"
)
```

- Keep the VPS and domain paid until the end of the retention judging.
- Report usage honestly: list the team's own addresses (deployer, relayer, attesters, personal wallets) and exclude them from every number.
