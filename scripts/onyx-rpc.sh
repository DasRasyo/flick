#!/usr/bin/env bash
# Run on the host. The API and signer mount this directory read-only.
set -euo pipefail
cd "$(dirname "$0")/../server/rpc"
file=onyx-1.txt

check_onyx_rpc() {
  local url="$1"
  if ! [[ "$url" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?(/[a-zA-Z0-9._~/-]*)?$ ]]; then
    echo "Expected a public HTTPS RPC URL without credentials or query parameters." >&2
    return 1
  fi
  curl -fsS --max-time 6 -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"status","params":{}}' "$url" |
    jq -er '.result | select(.node_info.network == "onyx-1") | .sync_info |
      select(.catching_up == false and (.latest_block_height | tonumber) > 0) |
      (now - (.latest_block_time | sub("[.][0-9]+Z$"; "Z") | fromdateiso8601)) as $age |
      select($age >= -30 and $age <= 60) | "onyx-1 block " + (.latest_block_height | tostring)'
}

case "${1:-}" in
  init)
    if [[ ! -e "$file" ]]; then
      (umask 022; set -C; cat onyx-1.example > "$file")
    fi
    echo "Using $PWD/$file"
    ;;
  list)
    cat "$file"
    ;;
  add)
    [[ -f "$file" ]] || { echo "Run scripts/onyx-rpc.sh init first." >&2; exit 1; }
    url="${2:?Usage: scripts/onyx-rpc.sh add https://host}"
    url="${url%/}"
    check_onyx_rpc "$url" || { echo "Onyx status check failed. List unchanged." >&2; exit 1; }
    if awk -v target="$url" '
      function norm(u) { sub(/\/+$/, "", u); sub(/:443$/, "", u); return tolower(u) }
      norm($1)==norm(target) { found=1 } END { exit !found }' "$file"; then
      echo "Already listed."
    else
      printf '\n%s\n' "$url" >> "$file"
      echo "Added to $file. Check API and signer logs after the next refresh."
    fi
    ;;
  check)
    while read -r url || [[ -n "$url" ]]; do
      [[ -n "$url" && "$url" != "#"* ]] || continue
      if result=$(check_onyx_rpc "$url"); then
        echo "$url  $result"
      else
        echo "Unavailable, invalid or stale entry" >&2
      fi
    done < "$file"
    ;;
  *)
    echo "Usage: scripts/onyx-rpc.sh init | list | check | add https://host" >&2
    exit 2
    ;;
esac
