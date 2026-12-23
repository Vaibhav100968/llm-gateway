#!/usr/bin/env bash
# Walks the running compose stack through the normal path and every outage we claim to handle.
# Pass --outages to also stop Redis and Kafka for a few seconds each.
set -uo pipefail
G=http://localhost:8080 M=http://localhost:4000
fail=0
ask() { curl -s -m 40 -D /tmp/gw-h -o /tmp/gw-b -w '%{http_code}' $G/v1/chat/completions -H 'authorization: Bearer sk-demo' -H 'content-type: application/json' "${@:2}" -d "$1"; }
q() { printf '{"model":"fast","messages":[{"role":"user","content":"%s"}]%s}' "$1" "${2:-}"; }
hdr() { grep -i "^x-gateway-$1:" /tmp/gw-h | tr -d '\r' | cut -d' ' -f2; }
check() { if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "FAIL  $1: wanted '$3', got '$2'"; fail=1; fi; }
mock() { curl -s -X POST $M/admin/$1 -H 'content-type: application/json' -d "$2" >/dev/null; }
R=$RANDOM$RANDOM
trap 'curl -s -X POST $M/admin/reset >/dev/null' EXIT
curl -s -X POST $M/admin/reset >/dev/null

check "first ask is a miss"             "$(ask "$(q "What is the boiling point of water in run $R?")") $(hdr cache) $(hdr provider)" "200 miss anthropic"
sleep 0.3
check "same ask hits exactly"           "$(ask "$(q "What is the boiling point of water in run $R?")") $(hdr cache)" "200 exact"
check "paraphrase hits semantically"    "$(ask "$(q "What's the boiling point of water in run $R")") $(hdr cache)" "200 semantic"
check "streaming ends with DONE"        "$(ask "$(q "stream me $R" ',"stream":true')") $(tail -c 16 /tmp/gw-b | tr -d '\n')" "200 data: [DONE]"
check "bad key is refused"              "$(curl -s -o /dev/null -w '%{http_code}' $G/v1/chat/completions -H 'content-type: application/json' -d "$(q hi)")" "401"
mock anthropic '{"mode":"down"}'
check "provider down: other one answers" "$(ask "$(q "outage $R")") $(hdr provider)" "200 openai"
mock anthropic '{"mode":"ok"}'; mock openai '{"mode":"die_midway"}'
ask "$(q "midway $R" ',"stream":true' | sed 's/"fast"/"gpt-6-luna"/')" >/dev/null
check "death midway is reported, no DONE" "$(grep -c provider_stream_failed /tmp/gw-b) $(grep -c DONE /tmp/gw-b)" "1 0"
mock anthropic '{"mode":"down"}'; mock openai '{"mode":"down"}'
check "everything down is a clean 502"  "$(ask "$(q "dark $R")")" "502"
curl -s -X POST $M/admin/reset >/dev/null
if [ "${1:-}" = --outages ]; then
  sleep 11 # let the circuits close again
  docker compose stop -t 1 redis kafka >/dev/null 2>&1
  check "Redis and Kafka down: still answers" "$(ask "$(q "no redis $R")")" "200"
  docker compose start redis kafka >/dev/null 2>&1
  for _ in $(seq 20); do sleep 1; ask "$(q "back again $R")" >/dev/null; [ "$(hdr cache)" = exact ] && break; done
  check "cache recovers by itself"      "$(hdr cache)" "exact"
  sleep 0.2; check "and so does its vector index" "$(ask "$(q "Back again, $R!")") $(hdr cache)" "200 semantic"
fi
exit $fail
