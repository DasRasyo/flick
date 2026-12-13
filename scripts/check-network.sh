#!/usr/bin/env bash
# Read-only snapshot of the selected RPC. No keybase or account needed.
set -euo pipefail
. "$(dirname "$0")/networks.sh"
net "${1:?use dev, onyx or mainnet}"
curl -fsS --max-time 20 -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"status","params":{}}' "$RPC" |
node -e '
  const fail = message => { console.error(message); process.exit(1) }
  let result
  try { result = JSON.parse(require("node:fs").readFileSync(0, "utf8")).result }
  catch { fail("No readable RPC status. Check connectivity and retry.") }
  const network = result?.node_info?.network
  const sync = result?.sync_info
  if (!network || !sync) fail("Missing node or synchronization status.")
  const { latest_block_height: height, latest_block_time: time, catching_up: syncing } = sync
  console.log("Chain", network, "| block", height, "| time", time, "| catching_up", syncing)
  if (network !== process.argv[1]) fail("Expected chain " + process.argv[1])
  if (syncing !== false) fail("RPC has not confirmed synchronization.")
  if (!/^[1-9][0-9]*$/.test(String(height))) fail("No valid block height.")
  const age = Date.now() - Date.parse(time)
  if (!Number.isFinite(age) || Math.abs(age) > 300000) fail("Check block time and local clock (5 minute tolerance).")
  console.log("RPC snapshot OK. Repeat to confirm the block height advances.")
' "$CHAIN_ID"
