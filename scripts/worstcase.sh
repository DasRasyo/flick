#!/usr/bin/env bash
# Worst-case gas for handle deliveries: fills buckets with many waiting
# envelopes (140-byte memos) on one handle, then measures SendToHandle, Bind
# and ClaimPending. Args: <keybase dir> <password> <admin key> <attester key> <realm path>
set -uo pipefail
export PATH="$HOME/go/bin:$PATH"
GK="$1"; PW="$2"; ADMIN="$3"; BOT="$4"; P="$5"; R="${FLICK_RPC:-http://127.0.0.1:26657}"
H="discord:$(date +%s)"
MEMO=$(printf 'm%.0s' $(seq 140))
call() { local key=$1; shift; echo "$PW" | gnokey maketx call -pkgpath "$P" -gas-fee 1000000ugnot -gas-wanted 200000000 -broadcast -chainid dev -remote $R -home "$GK" -insecure-password-stdin "$@" "$key" 2>&1 | grep -E "GAS USED|Data:" | head -1; }
addr() { gnokey list -home "$GK" | grep " $1 " | sed -E 's/.*addr: (g1[0-9a-z]+).*/\1/'; }
TO=$(addr "$ADMIN")
for i in $(seq 1 41); do out=$(call "$ADMIN" -func SendToHandle -args "$H" -args 30000 -args 0 -args "" -args "$MEMO" -send 130000ugnot); [ $i = 1 -o $i = 20 -o $i = 41 ] && echo "SendToHandle #$i: $out"; done
echo "Bind (pays 5): $(call "$BOT" -func Bind -args "$H" -args "$TO")"
echo "ClaimPending 20: $(call "$ADMIN" -func ClaimPending -args "$H" -args 20)"
echo "ClaimPending 20: $(call "$ADMIN" -func ClaimPending -args "$H" -args 20)"
