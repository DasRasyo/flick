#!/usr/bin/env bash
# Starts a local gnodev chain (chain id "dev") with the Flick realm loaded at
# gno.land/r/test/flick and funded local-only dev keys:
#   test1 (deployer/admin), relayer, attester, alice, bob.
# Keys live in flick/.devkeys (gitignored); password for all: "devpassword".
# Usage: scripts/dev-chain.sh [extra gnodev flags]
set -euo pipefail
export PATH="$HOME/go/bin:$PATH"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
KH="$HERE/.devkeys"
PW=devpassword
mkdir -p "$KH"
# Public gnodev test mnemonic (well known, local test funds only; not a secret).
TEST1_MNEMONIC="source bonus chronic canvas draft south burst lottery vacant surface solve popular case indicate oppose farm nothing bullet exhibit title speed wink action roast"
addkey() { # name [mnemonic]
  local have
  have="$(gnokey list -home "$KH" 2>/dev/null || true)"
  if grep -q "^[0-9]*\. $1 " <<<"$have"; then return; fi
  local m="${2:-$(gnokey generate 2>/dev/null | tail -1)}"
  printf '%s\n%s\n%s\n' "$m" "$PW" "$PW" | gnokey add "$1" -recover -home "$KH" -insecure-password-stdin >/dev/null 2>&1
}
addkey test1 "$TEST1_MNEMONIC"
for k in relayer attester alice bob; do addkey "$k"; done
gnokey list -home "$KH"
# Realm source at the expected path inside a throwaway workspace.
WS="$HERE/.devkeys/ws/gno.land/r/test/flick"
rm -rf "$WS" && mkdir -p "$WS"
cp "$HERE"/realm/*.gno "$HERE"/realm/gnomod.toml "$WS"/
rm -f "$WS"/*_test.gno
cat > "$HERE/.devkeys/ws/gnowork.toml" <<'T'
T
ACCTS=()
for k in test1 relayer attester alice bob; do
  a=$(gnokey list -home "$KH" | grep "^[0-9]*\. $k " | sed -E 's/.*addr: (g1[0-9a-z]+).*/\1/')
  ACCTS+=(-add-account "$a=1000000000000ugnot")
done
# The full-stack test also runs each online role from its own disposable keybase.
if [ "${FLICK_TEST_SPLIT_KEYS:-}" = 1 ]; then
  for k in relayer attester; do
    mkdir -p "$HERE/$k"
    (KH="$HERE/$k"; addkey "$k")
    a=$(gnokey list -home "$HERE/$k" | sed -nE 's/.*addr: (g1[0-9a-z]+).*/\1/p')
    ACCTS+=(-add-account "$a=1000000000000ugnot")
  done
fi
cd "$HERE/.devkeys/ws"
exec gnodev local -home "$KH" -no-watch -paths gno.land/r/test/flick "${ACCTS[@]}" "$@" "$WS"
