#!/usr/bin/env bash
# Initial setup with the deployer. Pass only public attester addresses.
# scripts/setup.sh <dev|onyx|mainnet> <admin key> <primary g1> <backup g1> [app url] [gnokey -home dir]
set -euo pipefail
export PATH="$HOME/go/bin:$PATH"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
. "$HERE/scripts/networks.sh"
net "${1:?network}"
KEY="${2:?admin key}"; PRIMARY="${3:?primary address}"; BACKUP="${4:?offline backup address}"
URL="${5:-}"; KHOME="${6:-}"
fail() { echo "$*" >&2; exit 1; }
[ "$#" -le 6 ] || fail "Unexpected setup arguments"
ADDR=$(deployer_address "$KEY" "$KHOME")
PKG="gno.land/r/$ADDR/flick"
if [ "$1" = dev ] && [ "${FLICK_REALM:-}" = gno.land/r/test/flick ]; then PKG="$FLICK_REALM"; fi
for address in "$PRIMARY" "$BACKUP"; do
  [[ "$address" =~ ^g1[023456789acdefghjklmnpqrstuvwxyz]{38}$ ]] || fail "Expected a public g1 attester address"
  [ "$address" != "$ADDR" ] || fail "The administrator cannot be an attester"
done
[ "$PRIMARY" != "$BACKUP" ] || fail "Primary and backup must use different addresses"
if [ -n "$URL" ]; then
  [[ "$URL" =~ ^https://[a-zA-Z0-9._~-]+(:[0-9]+)?(/[a-zA-Z0-9._~/-]*)?$ ]] || fail "Expected an https app URL with a hostname and optional port/path"
  [ "${#URL}" -le 100 ] || fail "App URL must be at most 100 bytes"
fi
ARGS=(maketx call -pkgpath "$PKG" -gas-fee 30000ugnot -gas-wanted 25000000 -broadcast -chainid "$CHAIN_ID" -remote "$RPC")
if [ -n "$KHOME" ]; then ARGS+=(-home "$KHOME"); fi
call() {
  if [ "$CHAIN_ID" = dev ] && [ -n "${GNOKEY_PASSWORD:-}" ]; then
    printf '%s\n' "$GNOKEY_PASSWORD" | gnokey "${ARGS[@]}" "$@" -insecure-password-stdin "$KEY"
  else
    gnokey "${ARGS[@]}" "$@" "$KEY"
  fi
}
query() { gnokey query vm/qeval -data "$PKG.$1" -remote "$RPC" | sed -n 's/^data: //p' | tr -d '\\'; }
active() {
  local result
  result=$(query "IsAttester(\"$1\")") || return 1
  case "$result" in
    '(true bool)') echo true ;;
    '(false bool)') echo false ;;
    *) fail "Unable to verify attester address $1" ;;
  esac
}
# Validate both addresses against the realm before the first transaction.
config=$(query 'Config()')
[[ "$config" = *"\"admin\":\"$ADDR\""* ]] || fail "Check the deployed realm and administrator"
for address in "$PRIMARY" "$BACKUP"; do
  [[ "$config" != *"\"pendingAdmin\":\"$address\""* ]] || fail "The pending administrator cannot be an attester"
  active "$address" >/dev/null
done
registered=$(query 'Attesters()')
[[ "$registered" = '("['*']" string)' ]] || fail "Could not read registered attesters"
for address in "$PRIMARY" "$BACKUP"; do
  if [[ "$registered" != *"\"address\":\"$address\""* ]]; then
    call -func AddAttester -args "$address"
  fi
done
if [ -n "$URL" ] && [[ "$config" != *"\"appURL\":\"$URL\""* ]]; then
  call -func SetAppURL -args "$URL"
fi
registered=$(query 'Attesters()')
echo "$registered"
ready=true
for address in "$PRIMARY" "$BACKUP"; do
  [[ "$registered" = *"\"address\":\"$address\""* ]] || fail "Registration missing for $address"
  state=$(active "$address")
  echo "$address active=$state"
  if [ "$state" != true ]; then ready=false; fi
done
config=$(query 'Config()')
echo "$config"
if [ -n "$URL" ]; then [[ "$config" = *"\"appURL\":\"$URL\""* ]] || fail "App URL update not confirmed"; fi
[ "$ready" = true ] || fail "Registration pending. Check activeAt and rerun with the same addresses after activation."
