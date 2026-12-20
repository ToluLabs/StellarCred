#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

COMPOSE="${COMPOSE:-docker compose -f docker-compose.standalone.yml}"
NETWORK="${NETWORK:-standalone}"
SOURCE="${SOURCE:-stellarcred-local}"
STARTED_AT="$(date +%s)"

echo "==> Checking local prerequisites"
command -v docker >/dev/null || { echo "Docker is required" >&2; exit 1; }
command -v node >/dev/null || { echo "Node.js is required" >&2; exit 1; }
$COMPOSE config >/dev/null

echo "==> Starting ephemeral Stellar Standalone"
if ! $COMPOSE up -d --wait --wait-timeout 300; then
  # Healthcheck may lag/flake while Horizon+RPC are actually up; the
  # explicit readiness probe below is authoritative. Only fail there.
  echo "Compose healthcheck not green yet; probing Horizon/RPC directly" >&2
  $COMPOSE ps -a >&2 || true
fi

HORIZON_URL="${HORIZON_URL:-http://127.0.0.1:${STANDALONE_HORIZON_PORT:-8000}}"
RPC_URL="${RPC_URL:-http://127.0.0.1:${STANDALONE_RPC_PORT:-8000}/rpc}"

echo "==> Waiting for Horizon and Soroban RPC"
for _ in $(seq 1 120); do
  if curl -fsS "$HORIZON_URL/" >/dev/null 2>&1 &&
     curl -fsS -X POST "$RPC_URL" \
       -H 'Content-Type: application/json' \
       -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fsS "$HORIZON_URL/" >/dev/null || { echo "Horizon did not become ready; container logs:" >&2; $COMPOSE logs --no-color --tail=200 >&2 || true; exit 1; }
if ! curl -fsS -X POST "$RPC_URL" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' >/dev/null 2>&1; then
  LEGACY_RPC_URL="${RPC_URL%/rpc}/soroban/rpc"
  if curl -fsS -X POST "$LEGACY_RPC_URL" \
    -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' >/dev/null 2>&1; then
    RPC_URL="$LEGACY_RPC_URL"
  else
    echo "Soroban RPC did not become ready; container logs:" >&2
    $COMPOSE logs --no-color --tail=200 >&2 || true
    exit 1
  fi
fi

mkdir -p .soroban
: > .soroban/indexer.db

if [ -f circuits/target/fixture-manifest.json ] && [ "${FORCE_BUILD:-0}" != "1" ]; then
  echo "==> Reusing compiled circuit artifacts"
else
  echo "==> Compiling circuits"
  ./circuits/scripts/build.sh
fi

echo "==> Building contracts"
cargo build --release --target wasm32v1-none --locked

echo "==> Preparing local deployer"
command -v stellar >/dev/null || { echo "stellar CLI is required" >&2; exit 1; }
stellar network add "$NETWORK" \
  --rpc-url "$RPC_URL" \
  --network-passphrase "Standalone Network ; February 2017" >/dev/null 2>&1 || true

if ! stellar keys address "$SOURCE" >/dev/null 2>&1; then
  stellar keys generate --global "$SOURCE" --network "$NETWORK" >/dev/null
fi
DEPLOYER_ADDRESS="$(stellar keys address "$SOURCE")"
if ! curl -fsS "$HORIZON_URL/accounts/$DEPLOYER_ADDRESS" >/dev/null 2>&1; then
  curl -fsS "$HORIZON_URL/friendbot?addr=$DEPLOYER_ADDRESS" >/dev/null ||
    { echo "Failed to fund local deployer" >&2; exit 1; }
fi

ISSUER_PRIVATE_KEY="${ISSUER_PRIVATE_KEY:-$(node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update("stellarcred-demo-issuer").digest("hex"))')}"
export ISSUER_PRIVATE_KEY

STATE_FILE=".soroban/local-deployment.env"
if [ -f "$STATE_FILE" ] && [ "${FORCE_DEPLOY:-0}" != "1" ]; then
  echo "==> Reusing existing local deployment"
  set -a
  source "$STATE_FILE"
  set +a
else
  echo "==> Deploying contracts"
  SOURCE="$SOURCE" NETWORK="$NETWORK" STELLAR_RPC_URL="$RPC_URL" \
    ./scripts/deploy.sh | tee .soroban/deploy.log

  DEPLOY_LOG="$(cat .soroban/deploy.log)"
  for key in ISSUER_ADDRESS ISSUER_REGISTRY_ID CREDENTIAL_VERIFIER_ID PROOF_REGISTRY_ID GATED_POOL_ID; do
    value="$(printf '%s\n' "$DEPLOY_LOG" | grep -E "^NEXT_PUBLIC_${key}=" | tail -1 | cut -d= -f2-)"
    [ -n "$value" ] || { echo "Deployment did not emit NEXT_PUBLIC_${key}" >&2; exit 1; }
    export "NEXT_PUBLIC_$key=$value"
  done

  cat > "$STATE_FILE" <<EOF
NEXT_PUBLIC_STELLAR_NETWORK=$NETWORK
NEXT_PUBLIC_RPC_URL=$RPC_URL
NEXT_PUBLIC_NETWORK_PASSPHRASE=Standalone Network ; February 2017
NEXT_PUBLIC_ISSUER_ADDRESS=$NEXT_PUBLIC_ISSUER_ADDRESS
NEXT_PUBLIC_ISSUER_REGISTRY_ID=$NEXT_PUBLIC_ISSUER_REGISTRY_ID
NEXT_PUBLIC_CREDENTIAL_VERIFIER_ID=$NEXT_PUBLIC_CREDENTIAL_VERIFIER_ID
NEXT_PUBLIC_PROOF_REGISTRY_ID=$NEXT_PUBLIC_PROOF_REGISTRY_ID
NEXT_PUBLIC_GATED_POOL_ID=$NEXT_PUBLIC_GATED_POOL_ID
ISSUER_PRIVATE_KEY=$ISSUER_PRIVATE_KEY
EOF
fi

cp -f frontend/.env.example frontend/.env.local.tmp 2>/dev/null || true
cp -f "$STATE_FILE" frontend/.env.local

echo "==> Seed data ready"
elapsed=$(( $(date +%s) - STARTED_AT ))
echo "Local development bootstrap complete in ${elapsed}s"
echo "Network: $NETWORK"
echo "Horizon: $HORIZON_URL"
echo "Soroban RPC: $RPC_URL"
