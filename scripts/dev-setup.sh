#!/usr/bin/env bash
# After scripts/dev-chain.sh is up: registers the local "attester" dev key on
# gno.land/r/test/flick (admin = test1, the default gnodev deployer).
set -euo pipefail
export PATH="$HOME/go/bin:$PATH"
HERE="$(cd "$(dirname "$0")/.." && pwd)"; KH="$HERE/.devkeys"; R="${FLICK_RPC:-http://127.0.0.1:26657}"; P=gno.land/r/test/flick
for i in $(seq 1 60); do gnokey query vm/qeval -data "$P.Config()" -remote $R 2>/dev/null | grep -q admin && break; sleep 1; done
ATT=$(gnokey list -home "$KH" | grep "^[0-9]*\. attester " | sed -E 's/.*addr: (g1[0-9a-z]+).*/\1/')
OUT=$(echo devpassword | gnokey maketx call -pkgpath $P -func AddAttester -args "$ATT" -gas-fee 1000000ugnot -gas-wanted 30000000 \
  -broadcast -chainid dev -remote $R -home "$KH" -insecure-password-stdin test1 2>&1 || true)
if echo "$OUT" | grep -qE "^OK|already an attester"; then
  echo "attester registered: $ATT"
else
  echo "$OUT" >&2
  echo "AddAttester failed (is scripts/dev-chain.sh running from this checkout?)" >&2
  exit 1
fi
gnokey query vm/qeval -data "$P.Attesters()" -remote $R | grep data
