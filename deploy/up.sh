#!/usr/bin/env bash
# Creates a local kind cluster and deploys everything to it. Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")/.."
CTX=kind-llm-gateway
k() { kubectl --context $CTX "$@"; } # always name the cluster, so this can't touch another one
docker image inspect llm-gateway:local >/dev/null 2>&1 || docker compose build mock
kind get clusters 2>/dev/null | grep -qx llm-gateway || kind create cluster --config deploy/k8s/kind.yaml
kind load docker-image llm-gateway:local --name llm-gateway
# metrics-server feeds CPU numbers to the autoscaler. kind's kubelet certificate is self-signed, hence the flag.
k apply -f https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.8.0/components.yaml
k -n kube-system patch deployment metrics-server --type=strategic -p \
  '{"spec":{"template":{"spec":{"containers":[{"name":"metrics-server","args":["--cert-dir=/tmp","--secure-port=10250","--kubelet-preferred-address-types=InternalIP","--kubelet-use-node-status-port","--metric-resolution=15s","--kubelet-insecure-tls"]}]}}}}'
k create namespace llm-gateway --dry-run=client -o yaml | k apply -f -
k apply -k deploy
k -n llm-gateway wait --for=condition=available deployment --all --timeout=300s
echo "gateway http://localhost:18080   dashboard http://localhost:18090   grafana http://localhost:13000"
