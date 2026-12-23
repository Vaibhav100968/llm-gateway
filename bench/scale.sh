#!/usr/bin/env bash
# Puts load on the kind cluster and records what the autoscaler does, about 2.5 minutes.
# Also deletes a pod under load, to check whether users notice.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=bench/results; mkdir -p $OUT
k() { kubectl --context kind-llm-gateway -n llm-gateway "$@"; }
sample() {
  while sleep 3; do
    echo "$(($(date +%s) - T0)),$(k get hpa gateway -o jsonpath='{.status.currentReplicas},{.status.desiredReplicas},{.status.currentMetrics[0].resource.current.averageUtilization}'),$(k get deploy gateway -o jsonpath='{.status.readyReplicas}')"
  done
}
echo "seconds,pods,wanted,cpu_percent,ready" > $OUT/scale.csv
T0=$(date +%s); sample >> $OUT/scale.csv & S=$!
trap 'kill $S 2>/dev/null' EXIT
(sleep 80; POD=$(k get pods -l app=gateway -o jsonpath='{.items[0].metadata.name}'); echo "deleting $POD"; k delete pod "$POD" --wait=false) &
# Reconnecting per request spreads load over new pods. Kept-alive connections would all stay on the first one.
k6 run -q --log-output=none --no-connection-reuse -e OUT=$OUT/scale.json -e URL=http://localhost:18080/v1/chat/completions \
  -e SCENARIO=stream -e CACHE=on -e VUS="${VUS:-300}" -e DURATION=120s bench/load.js
sleep 5; kill $S; wait $S 2>/dev/null || true; cat $OUT/scale.csv
