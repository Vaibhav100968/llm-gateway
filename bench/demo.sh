#!/usr/bin/env bash
# Five minutes of mixed traffic, so the dashboards have something to show:
# steady cached traffic on three models, a provider outage, and a burst of overload.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f bench/data/workload.json ] || npx tsx bench/workload.ts
M=http://localhost:4000
set_mock() { curl -s -X POST "$M/admin/$1" -H 'content-type: application/json' -d "$2" >/dev/null; }
trap 'curl -s -X POST $M/admin/reset >/dev/null; kill $(jobs -p) 2>/dev/null || true' EXIT
quiet() { k6 run -q --log-output=none "$@" bench/load.js >/dev/null; }

quiet -e SCENARIO=cache -e RATE=12 -e MODEL=fast &
quiet -e SCENARIO=cache -e RATE=12 -e MODEL=gpt-6-luna &
quiet -e SCENARIO=cache -e RATE=12 -e MODEL=smart &
sleep 110; echo "Anthropic goes down"; set_mock anthropic '{"mode":"down"}'
sleep 40;  echo "Anthropic is back";   set_mock anthropic '{"mode":"ok"}'
sleep 50;  echo "Overload burst"
quiet -e SCENARIO=overload -e VUS=750 -e DURATION=15s -e CACHE=off
wait
