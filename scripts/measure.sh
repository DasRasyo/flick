#!/usr/bin/env bash
# Runs every user flow against the local dev chain (scripts/dev-chain.sh) and
# prints gas used and storage delta per call. Used to size fees and deposits.
# Expects a freshly started chain (envelope ids 1-3 are created here).
set -uo pipefail
export PATH="$HOME/go/bin:$PATH"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
KH="$HERE/.devkeys"; R="${FLICK_RPC:-http://127.0.0.1:26657}"; P="${FLICK_PKG:-gno.land/r/test/flick}"; DS="$KH/devsign"
[ -x "$DS" ] || (cd "$HERE/tools/devsign" && go build -o "$DS" .)
for i in $(seq 1 60); do gnokey query vm/qeval -data "$P.Config()" -remote $R 2>/dev/null | grep -q admin && break; sleep 1; done
addr() { gnokey list -home "$KH" | grep "^[0-9]*\. $1 " | sed -E 's/.*addr: (g1[0-9a-z]+).*/\1/'; }
tx() { echo devpassword | gnokey maketx call -pkgpath $P -gas-fee 1000000ugnot -gas-wanted 50000000 -broadcast -chainid dev -remote $R -home "$KH" -insecure-password-stdin "$@" 2>&1 | grep -E "GAS USED|STORAGE DELTA|Data:|panic" | tr -s ' ' | tr '\n' ' '; echo; }
BOB=$(addr bob); ATT=$(addr attester)
echo -n "AddAttester: "; tx -func AddAttester -args $ATT ${FLICK_ADMIN:-test1}
for n in 1 2 3; do S=$(openssl rand -hex 32); echo -n "CreateLink#$n: "; tx -func CreateLink -args $("$DS" pub $S) -args 30000 -args 0 -args "hello" -send 1030000ugnot alice; eval "S$n=$S"; done
echo -n "ClaimLink: "; tx -func ClaimLink -args 2 -args $BOB -args $("$DS" sign $S2 dev $P 2 $BOB) relayer
echo -n "SendToHandle unbound (intent): "; tx -func SendToHandle -args discord:12345 -args 30000 -args 0 -args 0123456789abcdef0123456789abcdef -args "" -send 2030000ugnot alice
echo -n "SendToHandle unbound (no intent): "; tx -func SendToHandle -args discord:12345 -args 30000 -args 0 -args "" -args "" -send 2030000ugnot alice
echo -n "Bind (2 pending): "; tx -func Bind -args discord:12345 -args $BOB attester
echo -n "SendToHandle bound: "; tx -func SendToHandle -args discord:12345 -args 0 -args 0 -args "" -args "" -send 1000000ugnot alice
echo -n "Pay new ref: "; tx -func Pay -args $BOB -args inv-1 -send 1000000ugnot alice
echo -n "Pay same ref: "; tx -func Pay -args $BOB -args inv-1 -send 1000000ugnot alice
echo -n "Cancel: "; tx -func Cancel -args 3 alice
gnokey query vm/qeval -data "$P.Stats()" -remote $R 2>&1 | grep data
