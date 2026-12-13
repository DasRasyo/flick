#!/usr/bin/env bash
# Disposable dev chain, server integration, mocked browser and real-chain browser tests.
# Requires npm ci in server/ and web/, gnodev, gnokey and Chromium.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/go/bin:$PATH"
export GNOROOT="${GNOROOT:-$HOME/gno-v1.8.0}"
export GNOKEY_PATH="$(command -v gnokey)"
command -v gnodev >/dev/null
if [ -z "${CHROME_PATH:-}" ] && [ -x '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' ]; then
  export CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
fi
work=$(mktemp -d)
cleanup() {
  local rc=$?
  trap - EXIT
  for pid in "${web_pid:-}" "${server_pid:-}" "${signer_pid:-}" "${chain_pid:-}"; do
    if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  done
  if [ "$rc" != 0 ]; then
    for log in "$work"/*.log; do [ ! -f "$log" ] || tail -15 "$log" | cut -c1-220; done
  fi
  rm -rf "${work:?}"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
wait_http() {
  local pid="$1" url="$2"
  for _ in $(seq 1 60); do
    kill -0 "$pid" 2>/dev/null || break
    if curl --max-time 2 -fs "$url" >/dev/null; then return 0; fi
    sleep 1
  done
  echo "Service unavailable at $url" >&2
  return 1
}

export FLICK_RPC=http://127.0.0.1:29657 FLICK_SERVER=http://127.0.0.1:18787 FLICK_URL=http://127.0.0.1:15173
export FLICK_REALM=gno.land/r/test/flick GNOKEY_HOME="$work/.devkeys" SHOTS_DIR="$work"
export IT_RPC="$FLICK_RPC" IT_REALM="$FLICK_REALM" IT_CHAIN_ID=dev IT_GNOKEY_HOME="$GNOKEY_HOME" IT_GNOKEY_PASSWORD=devpassword
unset FLICK_CONFIG DISCORD_TOKEN TELEGRAM_TOKEN
for url in "$FLICK_RPC" "$FLICK_SERVER" "$FLICK_URL" http://127.0.0.1:18888; do
  if curl -s --max-time 2 "$url" >/dev/null; then echo "Already in use: $url" >&2; exit 1; fi
done
mkdir "$work/scripts"
cp scripts/dev-chain.sh "$work/scripts/"
cp -R realm "$work/"
FLICK_TEST_SPLIT_KEYS=1 "$work/scripts/dev-chain.sh" -node-rpc-listener 127.0.0.1:29657 -web-listener 127.0.0.1:18888 >"$work/chain.log" 2>&1 &
chain_pid=$!
wait_http "$chain_pid" "$FLICK_RPC/status"
scripts/status.sh dev test1 | grep -F '"status":"live"'
# Exercise the real package builder against a free dev path, then decline
# the broadcast. This also measures the current sources against both caps.
if GNOKEY_PASSWORD=devpassword scripts/deploy.sh dev test1 "$GNOKEY_HOME" <<<abort >"$work/simulation.log" 2>&1; then
  echo "Unexpected successful deploy after cancellation" >&2
  exit 1
fi
grep -Fx 'aborted' "$work/simulation.log"
grep -E 'GAS USED|STORAGE|TOTAL' "$work/simulation.log"
primary=$(gnokey list -home "$GNOKEY_HOME" | awk '$2=="attester" {print $6}')
backup=$(gnokey list -home "$work/attester" | awk '$2=="attester" {print $6}')
GNOKEY_PASSWORD=devpassword scripts/setup.sh dev test1 "$primary" "$backup" "" "$GNOKEY_HOME"
GNOKEY_PASSWORD=devpassword scripts/setup.sh dev test1 "$primary" "$backup" "" "$GNOKEY_HOME"
(cd server && npm run build && npm run test:it)

# Retire the primary. Only the pre-registered backup is mounted on the new signer.
echo devpassword | gnokey maketx call -pkgpath "$FLICK_REALM" -func RemoveAttester -args "$primary" \
  -gas-fee 1000000ugnot -gas-wanted 30000000 -broadcast -chainid dev -remote "$FLICK_RPC" \
  -home "$GNOKEY_HOME" -insecure-password-stdin test1 >"$work/retire.log"
gnokey query vm/qeval -data "$FLICK_REALM.IsAttester(\"$primary\")" -remote "$FLICK_RPC" | grep -F '(false bool)'
# Verify that the private signer forwards the confirmed Bind payout to the API.
echo devpassword | gnokey maketx call -pkgpath "$FLICK_REALM" -func SendToHandle \
  -args telegram:909002001 -args 30000 -args 0 -args "" -args "isolated signer test" -send 430000ugnot \
  -gas-fee 1000000ugnot -gas-wanted 40000000 -broadcast -chainid dev -remote "$FLICK_RPC" \
  -home "$GNOKEY_HOME" -insecure-password-stdin test1 >"$work/waiting.log"
# Skip .env entirely, including any real bot settings.
socket="$work/a.sock"
env -i HOME="$HOME" PATH="$PATH" WEB_URL="$FLICK_URL" RPC_URL="$FLICK_RPC" \
  GNOKEY_HOME="$work/attester" GNOKEY_PATH="$GNOKEY_PATH" GNOKEY_PASSWORD=devpassword DB_PATH=:memory: \
  ATTESTER_SOCKET="$socket" node server/dist/signer.js >"$work/signer.log" 2>&1 &
signer_pid=$!
for _ in $(seq 1 30); do
  [ ! -S "$socket" ] || break
  kill -0 "$signer_pid" || exit 1
  sleep 1
done
[ -S "$socket" ] || exit 1
env -i HOME="$HOME" PATH="$PATH" PORT=18787 WEB_URL="$FLICK_URL" RPC_URL="$FLICK_RPC" \
  TURNSTILE_ORIGIN="$FLICK_SERVER" TURNSTILE_SITE_KEY="local-browser-fixture" \
  ATTESTER_SOCKET="$socket" BIND_SECRET=dev-only-bind-test-0123456789abcdef \
  GNOKEY_HOME="$work/relayer" GNOKEY_PATH="$GNOKEY_PATH" GNOKEY_PASSWORD=devpassword DB_PATH=:memory: \
  KEEPER_ENABLED=false node server/dist/main.js >"$work/server.log" 2>&1 &
server_pid=$!
wait_http "$server_pid" "$FLICK_SERVER/api/health"
node --input-type=module <<'JS'
import { BindTokens } from './server/dist/util/bindtoken.js';
const {token} = new BindTokens('dev-only-bind-test-0123456789abcdef', 600).issue('telegram:909002001');
const url = process.env.FLICK_SERVER + '/api/link';
const body = JSON.stringify({token, proof: "dev-fixture", address: 'g1z2plytve3346nrmxpp3sstwy3a64zqfgm3sjsg'});
const bind = async () => (await fetch(url, {method:'POST', headers:{'content-type':'application/json'}, body})).json();
const sent = await bind();
if (!sent.txHash || sent.delivered !== 1 || sent.deliveredAmount !== 400000 || !(await bind()).alreadyLinked) throw Error('Isolated signer failed: ' + (sent.code ?? 'unexpected reply'));
console.log('Isolated attester linked a dev account, reported 0.4 GNOT delivered and accepted a same-address retry.');
JS
cd web
export FLICK_CONFIG="$work/config.json"
node -e 'const c=require("./public/config.json"); console.log(JSON.stringify({...c, rpcUrl:process.env.FLICK_RPC, serverUrl:process.env.FLICK_SERVER, gnowebUrl:"http://127.0.0.1:18888"}))' >"$FLICK_CONFIG"
node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 15173 --strictPort --bypass-lock >"$work/vite.log" 2>&1 &
web_pid=$!
wait_http "$web_pid" "$FLICK_URL/config.json"
node e2e/real.e2e.cjs
FLICK_TEST_WIDGET=1 node e2e/mocked.e2e.cjs
