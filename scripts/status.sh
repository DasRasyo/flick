#!/usr/bin/env bash
# Shows whether the Flick realm of a deployer is inert (waiting for approval) or live.
#   scripts/status.sh <dev|onyx|mainnet> <deployer g1 address> [--wait]
set -euo pipefail
export PATH="$HOME/go/bin:$PATH"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
. "$HERE/scripts/networks.sh"
net "${1:?network}"; ADDR="${2:?deployer address}"; PKG="gno.land/r/$ADDR/flick"
if [ "$1" = dev ] && [ "${FLICK_REALM:-}" = gno.land/r/test/flick ]; then PKG="$FLICK_REALM"; fi
while :; do
  if S=$(read_package_meta "$PKG"); then
    echo "$(date '+%H:%M:%S') $PKG: $S"
    if [ "${3:-}" != "--wait" ] || [[ "$S" == *'"status":"live"'* ]]; then break; fi
  else
    echo "$(date '+%H:%M:%S') $PKG: cannot verify package status" >&2
    [ "${3:-}" = "--wait" ] || exit 1
  fi
  sleep 120
done
echo "Realm page: $GNOWEB/${PKG#gno.land/}"
