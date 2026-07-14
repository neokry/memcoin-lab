#!/usr/bin/env bash
set -euo pipefail

ROOT=/home/openclaw/Code/memecoin-lab
cd "$ROOT"

for attempt in 1 2 3; do
  /usr/bin/node ops/collect-confirmatory-creation-evidence.mjs
  if [[ ! -s data/confirmatory/creation-evidence.json ]]; then
    exit 0
  fi
  if /usr/bin/node dist/src/research/prepare-confirmatory-replay.js \
    confirmatory-freeze-v1.json \
    data/memecoin-lab.sqlite \
    data/research/pricing.sqlite \
    data/confirmatory/creation-evidence.json \
    data/confirmatory/oracle-manifest.json \
    data/confirmatory/risk-manifest.json \
    --include-pending; then
    exit 0
  fi
  if [[ "$attempt" -lt 3 ]]; then
    sleep 5
  fi
done

exit 1
