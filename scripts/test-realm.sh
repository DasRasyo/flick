#!/usr/bin/env bash
# Run against the checkout directly. Leave the installed Gno examples untouched.
set -euo pipefail
export GNOROOT="${GNOROOT:-$HOME/gno-v1.8.0}"
export PATH="$HOME/go/bin:$PATH"
cd "$(dirname "$0")/../realm"
exec gno test "$@" .
