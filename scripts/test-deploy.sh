#!/usr/bin/env bash
# Offline deploy/setup regression tests. Run on the stock macOS Bash as well as Linux.
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
export HOME="$work"
trap 'rm -rf "${work:?}"' EXIT
unset GNOKEY_PASSWORD FLICK_RPC FLICK_REALM
export REALM_SOURCE="$(cd ../realm && pwd)"
export ADMIN=g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5
export PRIMARY=g1z2plytve3346nrmxpp3sstwy3a64zqfgm3sjsg
export BACKUP=g1h2gdemq0rpxz8w793yfzjcaxyl32y6r67tjqvn
mkdir -p "$HOME/go/bin"
cat > "$HOME/go/bin/gnokey" <<'MOCK'
#!/usr/bin/env bash
set -eu
echo "$*" >> "$HOME/calls"
if [[ "$1" = list || "$1" = maketx ]]; then
  if [[ -n "${KEY_DIR:-}" ]]; then
    [[ " $* " = *" -home $KEY_DIR "* ]] || exit 2
  else
    [[ " $* " != *" -home "* ]] || exit 2
  fi
fi
case "$1" in
  list) echo "0. demo.test (local) - addr: $ADMIN pub: test" ;;
  query)
    case "$*" in
      *qpkgmeta_json*)
        state=${PACKAGE_STATE:-absent}
        case "$state" in
          failed) exit 1 ;;
          malformed) echo 'data: {"status":"absent"'; exit 0 ;;
          wrong) echo 'data: {"path":"other","status":"absent"}'; exit 0 ;;
          changed) if [ "$(grep -c qpkgmeta_json "$HOME/calls")" = 1 ]; then state=absent; else state=inert; fi ;;
        esac
        printf 'data: {"path":"%s", "status": "%s"}\n' "$4" "$state" ;;
      *Config*)
        url=""
        if grep -q ' -func SetAppURL ' "$HOME/calls"; then url=https://flick.example; fi
        printf 'data: ("{\"admin\":\"%s\",\"appURL\":\"%s\"}" string)\n' "$ADMIN" "$url" ;;
      *Attesters*)
        printf 'data: ("['
        sep=''
        for addr in "$PRIMARY" "$BACKUP"; do
          if grep -q " -func AddAttester -args $addr " "$HOME/calls"; then
            printf '%s{\"address\":\"%s\",\"activeAt\":1}' "$sep" "$addr"
            sep=','
          fi
        done
        echo ']" string)' ;;
      *IsAttester*)
        if [[ "$*" == *"$BACKUP"* && "${DELAY:-}" = 1 ]]; then echo 'data: (false bool)'
        else echo 'data: (true bool)'; fi ;;
      *) echo 'data: []' ;;
    esac ;;
  maketx)
    # Compare the packaged sources before the temporary build directory is removed.
    if [ "$2" = addpkg ]; then
      (
        while [ "$1" != -pkgdir ]; do shift; done
        for src in "$REALM_SOURCE"/*.gno; do
          dest="$2/${src##*/}"
          case "$src" in
            *_test.gno) [ ! -e "$dest" ] || exit 1 ;;
            *) cmp "$src" "$dest" || exit 1 ;;
          esac
        done
      )
    fi
    if [[ " $* " = *' -simulate only '* ]]; then
      echo "${SIM_OUTPUT-OK!}"
      exit "${SIM_EXIT-0}"
    fi
    echo 'OK!' ;;
esac
MOCK
chmod +x "$HOME/go/bin/gnokey"
for KEY_DIR in '' "$HOME/test keys"; do
  export KEY_DIR
  : > "$HOME/calls"
  bash deploy.sh dev demo.test "$KEY_DIR" <<<deploy >/dev/null
  for run in 1 2; do
    bash setup.sh dev demo.test "$PRIMARY" "$BACKUP" https://flick.example "$KEY_DIR" >/dev/null
  done
  [ "$(grep -c ' -func AddAttester ' "$HOME/calls")" = 2 ]
  [ "$(grep -c ' -func SetAppURL ' "$HOME/calls")" = 1 ]
  if DELAY=1 bash setup.sh dev demo.test "$PRIMARY" "$BACKUP" https://flick.example "$KEY_DIR" >"$HOME/check" 2>&1; then exit 1; fi
  grep -q 'Registration pending' "$HOME/check"
  [ "$(grep -c ' -func AddAttester ' "$HOME/calls")" = 2 ]
  grep -q 'addpkg .* -broadcast demo.test' "$HOME/calls"
  grep -q 'call .* -func AddAttester' "$HOME/calls"
  grep -q 'call .* -func SetAppURL' "$HOME/calls"
done
reject() {
  : > "$HOME/calls"
  if bash "$@" <<<deploy >/dev/null 2>&1; then echo "Unexpected success: $*" >&2; exit 1; fi
  if grep -q ' -broadcast ' "$HOME/calls"; then echo 'Unexpected broadcast' >&2; exit 1; fi
}
SIM_OUTPUT='connection lost' reject deploy.sh dev demo.test "$KEY_DIR"
SIM_EXIT=1 reject deploy.sh dev demo.test "$KEY_DIR"
reject deploy.sh dev 'demo.testx' "$KEY_DIR"
for state in failed malformed wrong unknown inert changed; do
  PACKAGE_STATE="$state" reject deploy.sh dev demo.test "$KEY_DIR"
done
PACKAGE_STATE=failed reject status.sh dev "$ADMIN"
: > "$HOME/calls"
PACKAGE_STATE=live bash deploy.sh dev demo.test "$KEY_DIR" <<<deploy >/dev/null
if grep -q maketx "$HOME/calls"; then exit 1; fi
PACKAGE_STATE=inert bash deploy.sh dev demo.test "$KEY_DIR" <<<replace >/dev/null
grep -q 'addpkg .* -broadcast demo.test' "$HOME/calls"
reject setup.sh dev demo.test "$PRIMARY" "$PRIMARY"
reject setup.sh dev demo.test "$PRIMARY" "$ADMIN"
reject setup.sh dev demo.test "$PRIMARY" invalid
reject setup.sh dev demo.test "$PRIMARY"
reject setup.sh dev demo.test "$PRIMARY" "$BACKUP" 'https://example.org/?bad' "$KEY_DIR"
cat > "$HOME/go/bin/curl" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$*" == *'"method":"status"'* ]] || exit 1
printf '%s' "$STATUS_BODY"
MOCK
chmod +x "$HOME/go/bin/curl"
export PATH="$HOME/go/bin:$PATH"
now=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
export STATUS_BODY='{"result":{"node_info":{"network":"onyx-1"},"sync_info":{"latest_block_height":"42","latest_block_time":"'"$now"'","catching_up":false}}}'
bash check-network.sh onyx >/dev/null
reject check-network.sh mainnet
STATUS_BODY="${STATUS_BODY/false/true}" reject check-network.sh onyx
STATUS_BODY="${STATUS_BODY/$now/2001-01-01T00:00:00Z}" reject check-network.sh onyx
STATUS_BODY='{}' reject check-network.sh onyx
STATUS_BODY='unavailable' reject check-network.sh onyx
echo 'Network, deploy and setup checks passed'
