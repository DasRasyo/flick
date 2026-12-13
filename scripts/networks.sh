# Network table shared by the deploy scripts. Source it, then call net <name>.
# FLICK_RPC / FLICK_GNOWEB override the endpoints (e.g. if an RPC moves).
net() {
  case "$1" in
    dev)     CHAIN_ID=dev;       RPC=${FLICK_RPC:-http://127.0.0.1:26657};     GNOWEB=${FLICK_GNOWEB:-http://127.0.0.1:8888};          GPAS="" ;;
    onyx)    CHAIN_ID=onyx-1;    RPC=${FLICK_RPC:-https://rpc.latest.testnets.gno.land:443}; GNOWEB=${FLICK_GNOWEB:-https://onyx.testnets.gno.land}; GPAS=https://gpas.onyx.testnets.gno.land ;;
    mainnet) CHAIN_ID=gnoland-1; RPC=${FLICK_RPC:-https://rpc.gno.land:443};                 GNOWEB=${FLICK_GNOWEB:-https://gno.land};               GPAS=https://gpas.gno.land ;;
    *) echo "unknown network: $1 (dev|onyx|mainnet)" >&2; return 1 ;;
  esac
}

# Look up an exact key name. Keep argument arrays nonempty even without a
# custom keybase: Bash 3.2 (macOS) treats an empty array as unset under -u.
deployer_address() {
  local key="$1" home="$2" addr
  local args=(list)
  if [ -n "$home" ]; then args+=(-home "$home"); fi
  addr=$(gnokey "${args[@]}" | awk -v key="$key" '$2 == key && $5 == "addr:" {print $6}') || return 1
  if ! [[ "$addr" =~ ^g1[0-9a-z]+$ ]]; then
    echo "Could not resolve a unique address for key $key" >&2
    return 1
  fi
  printf '%s\n' "$addr"
}

# An unavailable node is not evidence that a path is free. Validate the
# response for the exact path and preserve GPAS diagnostics for the operator.
read_package_meta() {
  gnokey query vm/qpkgmeta_json -data "$1" -remote "$RPC" | sed -n 's/^data: //p' | node -e '
    try {
      const m = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      if (m.path !== process.argv[1] || !["absent", "inert", "live"].includes(m.status)) process.exit(1);
      console.log(JSON.stringify(m));
    } catch { process.exit(1); }
  ' "$1"
}
