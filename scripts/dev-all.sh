#!/usr/bin/env bash
# Starts the whole local stack after scripts/dev-chain.sh is running in
# another terminal: registers the dev attester, writes server/.env for the
# dev chain (if missing), then runs the server (:8787) and the web app (:5173).
# Ports are fixed; for other ports start the parts by hand (see README).
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
"$HERE/scripts/dev-setup.sh"   # also succeeds if already registered
if [ ! -f "$HERE/server/.env" ]; then
  cat > "$HERE/server/.env" <<ENV
WEB_URL=http://127.0.0.1:5173
CHAIN_ID=dev
RPC_URL=http://127.0.0.1:26657
REALM_PATH=gno.land/r/test/flick
GNOKEY_HOME=$HERE/.devkeys
GNOKEY_PASSWORD=devpassword
RELAYER_KEY=relayer
ATTESTER_KEY=attester
BIND_SECRET=$(openssl rand -hex 32)
KEEPER_ENABLED=true
ENV
  echo "wrote server/.env (dev chain only)"
fi
# Track only this script’s processes. A process-group signal can close
# unrelated jobs when the parent shell does not have job control.
(cd "$HERE/server" && npm install --silent)
(cd "$HERE/web" && npm install --silent)
(cd "$HERE/server" && exec node_modules/.bin/tsx watch --env-file-if-exists=.env src/main.ts) &
SERVER=$!
(cd "$HERE/web" && exec node_modules/.bin/vite --host 127.0.0.1 --port 5173 --strictPort) &
WEB=$!
cleanup() {
  kill "$SERVER" "$WEB" 2>/dev/null || true
  wait "$SERVER" 2>/dev/null || true
  wait "$WEB" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM
# Bash 3.2 has no wait -n.
while kill -0 "$SERVER" 2>/dev/null && kill -0 "$WEB" 2>/dev/null; do sleep 1; done
if ! kill -0 "$SERVER" 2>/dev/null; then wait "$SERVER"; else wait "$WEB"; fi
