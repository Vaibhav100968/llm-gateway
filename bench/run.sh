#!/usr/bin/env bash
# Runs the whole benchmark against the compose stack, about 6 minutes. One part at a time:
# parallel runs would compete for CPU and spoil the numbers.
#   bench/run.sh [cache|stream|overload]   (default: all)
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=bench/results; mkdir -p $OUT
M=http://localhost:4000
up() { env "$@" docker compose up -d >/dev/null 2>&1; until curl -sf localhost:8080/readyz >/dev/null; do sleep 0.5; done; sleep 2; }
reset() { curl -s -X POST $M/admin/reset >/dev/null; docker compose exec -T redis redis-cli flushall >/dev/null; }
load() { k6 run -q -e OUT="$OUT/$1.json" "${@:2}" bench/load.js; }

cache() {
  [ -f bench/data/workload.json ] || npx tsx bench/workload.ts
  up LOG_LEVEL=info
  for c in off on; do
    reset; sleep 1
    load "cache-$c" -e SCENARIO=cache -e CACHE=$c -e RATE=60
    # Counted by the mock itself, so it doesn't rely on the gateway's own books.
    curl -s $M/admin/stats | tee "$OUT/cache-$c-provider.json"; echo
  done
}
stream() {
  up MAX_CONCURRENCY=2000 MAX_QUEUE=2000
  curl -s -X POST $M/admin/openai -H 'content-type: application/json' -d '{"tokenMs":25,"jitterMs":0}' >/dev/null
  for n in 100 250 500 1000; do for t in direct gateway; do
    load "stream-$n-$t" -e SCENARIO=stream -e TARGET=$t -e VUS=$n -e DURATION=15s -e CACHE=off
  done; done
  curl -s -X POST $M/admin/reset >/dev/null
}
overload() {
  up MAX_CONCURRENCY=100 MAX_QUEUE=50
  load overload -e SCENARIO=overload -e VUS=400 -e DURATION=15s -e CACHE=off
}
if [ $# -eq 0 ]; then cache; stream; overload; else "$1"; fi
