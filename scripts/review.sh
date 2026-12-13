#!/usr/bin/env bash
# Reproducible internal checks. No production services or operator credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
printf 'Internal review of working tree at %s\n' "$(git rev-parse --short HEAD 2>/dev/null || echo source-archive)"
scripts/test-realm.sh -v
scripts/test-deploy.sh
(cd server && node --import tsx ../scripts/test-amounts.ts && node --import tsx ../scripts/test-text.ts && node --import tsx ../scripts/test-requests.mjs)
(cd server && npm run typecheck && npm test && npm run build)
(cd web && npm test && npm run build)
scripts/test-stack.sh
printf 'Automated checks passed. Record manual release checks separately (docs/operations.md).\n'
