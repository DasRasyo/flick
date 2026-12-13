#!/usr/bin/env bash
# Deploys the Flick realm to gno.land/r/<deployer address>/flick.
#
#   scripts/deploy.sh <dev|onyx|mainnet> <gnokey key name> [gnokey -home dir]
#
# The realm is immutable once deployed: this script simulates first, shows
# the cost and asks for confirmation before broadcasting. Test files are not
# deployed (they stay in the repo). The deployer becomes the realm admin.
set -euo pipefail
export PATH="$HOME/go/bin:$PATH"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
. "$HERE/scripts/networks.sh"
NETWORK="${1:?network: dev|onyx|mainnet}"; KEY="${2:?gnokey key name}"; KHOME="${3:-}"
net "$NETWORK"
# Non-interactive use (local tests only): GNOKEY_PASSWORD is fed on stdin.
gk() { if [ -n "${GNOKEY_PASSWORD:-}" ]; then printf '%s\n' "$GNOKEY_PASSWORD" | gnokey "$@" -insecure-password-stdin; else gnokey "$@"; fi; }

ADDR=$(deployer_address "$KEY" "$KHOME")
PKG="gno.land/r/$ADDR/flick"

STATUS=$(read_package_meta "$PKG") || { echo "Cannot verify package status. Nothing sent." >&2; exit 1; }
echo "Network:  $NETWORK ($CHAIN_ID, $RPC)"
echo "Deployer: $ADDR"
echo "Path:     $PKG"
echo "Status:   $STATUS"
confirmation=deploy
if [[ "$STATUS" == *'"status":"live"'* ]]; then echo "Already live. Nothing to do."; exit 0; fi
if [[ "$STATUS" == *'"status":"inert"'* ]]; then
  echo "Waiting for approval. Leave the package in place unless you intend to replace the code and possibly restart review."
  confirmation=replace
fi

BAL=$(gnokey query "bank/balances/$ADDR" -remote "$RPC" 2>/dev/null | sed -n 's/^data: "\(.*\)"/\1/p' || true)
echo "Balance:  ${BAL:-0}"

BUILD="$(mktemp -d)"; trap 'rm -rf "${BUILD:?}"' EXIT
for f in "$HERE"/realm/*.gno; do case "$f" in *_test.gno) ;; *) cp "$f" "$BUILD/" ;; esac; done
printf 'module = "%s"\ngno = "0.9"\n' "$PKG" > "$BUILD/gnomod.toml"

# Deploying costs about 116 KB of storage deposit (~11.62 GNOT at 100 ugnot/byte)
# plus gas (~88M gas; 11.72 GNOT total with the 0.1 GNOT gas fee below, measured).
# The deposit is charged when the package is enabled (after GPAS approval), not
# at submit, so keep the balance until the package is live.
ARGS=(maketx addpkg -pkgpath "$PKG" -pkgdir "$BUILD" -gas-fee 100000ugnot -gas-wanted 100000000
      -max-deposit 15000000ugnot -chainid "$CHAIN_ID" -remote "$RPC")
if [ -n "$KHOME" ]; then ARGS+=(-home "$KHOME"); fi
echo; echo "Simulating... (enter the $KEY password when asked)"
if ! SIM=$(gk "${ARGS[@]}" -simulate only "$KEY" 2>&1) || ! grep -qE '^OK![[:space:]]*$' <<<"$SIM"; then
  printf '%s\n' "$SIM" >&2
  echo "Simulation failed: nothing was sent." >&2
  exit 1
fi
grep -E "GAS USED|STORAGE|TOTAL|INFO" <<<"$SIM" || true
echo
read -r -p "Deploy $PKG to $NETWORK? This cannot be undone. Type '$confirmation' to continue: " ok
[ "$ok" = "$confirmation" ] || { echo "aborted"; exit 1; }
if ! latest=$(read_package_meta "$PKG") || [ "$latest" != "$STATUS" ]; then
  echo "Package status changed or could not be verified. Nothing sent." >&2
  exit 1
fi
gk "${ARGS[@]}" -broadcast "$KEY"
echo
echo "Submitted. Check status with: scripts/status.sh $NETWORK $ADDR"
[ -n "$GPAS" ] && echo "Approval status: $GPAS/?path=$PKG"
echo "Realm page once live: $GNOWEB/r/$ADDR/flick"
