#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

COMPOSE="${COMPOSE:-docker compose -f docker-compose.standalone.yml}"
$COMPOSE ps --status running >/dev/null

if [ ! -f .soroban/local-deployment.env ]; then
  ./scripts/dev-bootstrap.sh
fi

set -a
source .soroban/local-deployment.env
set +a
export STELLAR_NETWORK=standalone
export STELLAR_RPC_URL="${NEXT_PUBLIC_RPC_URL:-http://127.0.0.1:8000/rpc}"
export STELLAR_NETWORK_PASSPHRASE="${NEXT_PUBLIC_NETWORK_PASSPHRASE:-Standalone Network ; February 2017}"

SOURCE="${SOURCE:-stellarcred-local}"
DEMO_NAME="stellarcred-e2e-$$"

cleanup() {
  set +e
  stellar keys rm --force "$DEMO_NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if ! stellar keys address "$DEMO_NAME" >/dev/null 2>&1; then
  stellar keys generate "$DEMO_NAME" --network standalone >/dev/null
  DEMO_ADDRESS="$(stellar keys address "$DEMO_NAME")"
  curl -fsS "http://127.0.0.1:${STANDALONE_HORIZON_PORT:-8000}/friendbot?addr=$DEMO_ADDRESS" >/dev/null
fi

TMP="$(mktemp -d)"
trap 'cleanup; rm -rf "$TMP"' EXIT
./scripts/demo.sh | tee "$TMP/demo.log"

verified="$(grep -c '✅ Yes' "$TMP/demo.log" || true)"
if [ "$verified" -ne 3 ]; then
  echo "Expected 3 verified local proofs; observed $verified" >&2
  exit 1
fi

echo "Local E2E verified: 3/3 proofs"
