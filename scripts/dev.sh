#!/usr/bin/env bash
# dev.sh — Start the StellarCred local development environment.
#
# Launches the Next.js frontend (port 3000) and the indexer service (port 3001)
# in parallel after checking that both ports are free.
#
# Usage:
#   ./scripts/dev.sh
#
# Override either port if the default is already in use:
#   PORT=3002 INDEXER_PORT=3003 ./scripts/dev.sh
#
# Or set them in your shell before running:
#   export PORT=3002
#   export INDEXER_PORT=3003
#   ./scripts/dev.sh
#
# Stopping:
#   Press Ctrl-C once — the script forwards SIGINT to both child processes
#   and waits for them to exit cleanly.

set -euo pipefail

# ── Colour helpers ────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
BOLD='\033[1m'
NC='\033[0m'

info()  { echo -e "  ${BLUE}→${NC} $*"; }
ok()    { echo -e "  ${GREEN}✓${NC} $*"; }
warn()  { echo -e "  ${YELLOW}⚠${NC} $*" >&2; }
fatal() { echo -e "\n${RED}${BOLD}Error:${NC} $*\n" >&2; exit 1; }

# ── Port configuration ────────────────────────────────────────────────────────
# Both values can be overridden by environment variables before the script runs.
FRONTEND_PORT="${PORT:-3000}"
INDEXER_PORT="${INDEXER_PORT:-3001}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# ── Port availability check ───────────────────────────────────────────────────
# Uses /dev/tcp (bash built-in, no external dependency) to probe each port.
# Falls back to `nc` if running in a minimal shell environment.
port_in_use() {
  local port="$1"
  # Try bash /dev/tcp probe first (works in bash 3.2+, no extra tools needed).
  if (echo >/dev/tcp/127.0.0.1/"$port") 2>/dev/null; then
    return 0  # port is in use
  fi
  return 1  # port is free
}

check_port() {
  local port="$1"
  local service="$2"
  local override_var="$3"

  if port_in_use "$port"; then
    echo -e "\n${RED}${BOLD}Port $port is already in use.${NC}" >&2
    echo -e "The ${BOLD}${service}${NC} wants to bind to port ${BOLD}${port}${NC}, but something is already listening there." >&2
    echo -e "" >&2
    echo -e "To find what is using the port:" >&2
    echo -e "  ${BLUE}lsof -i :${port}${NC}       # macOS / Linux" >&2
    echo -e "  ${BLUE}netstat -ano | findstr :${port}${NC}  # Windows" >&2
    echo -e "" >&2
    echo -e "To start on a different port instead, set ${BOLD}${override_var}${NC}:" >&2
    echo -e "  ${BLUE}${override_var}=$((port + 1)) ./scripts/dev.sh${NC}" >&2
    echo -e "" >&2
    if [ "$override_var" = "PORT" ]; then
      echo -e "Note: when you change ${BOLD}PORT${NC}, also update ${BOLD}NEXT_PUBLIC_APP_URL${NC} in" >&2
      echo -e "  frontend/.env.local  to match the new port, e.g.:" >&2
      echo -e "  ${BLUE}NEXT_PUBLIC_APP_URL=http://localhost:$((port + 1))${NC}" >&2
    fi
    if [ "$override_var" = "INDEXER_PORT" ]; then
      echo -e "Note: when you change ${BOLD}INDEXER_PORT${NC}, also update ${BOLD}NEXT_PUBLIC_INDEXER_URL${NC} in" >&2
      echo -e "  frontend/.env.local  to match the new port, e.g.:" >&2
      echo -e "  ${BLUE}NEXT_PUBLIC_INDEXER_URL=http://localhost:$((port + 1))${NC}" >&2
    fi
    echo "" >&2
    return 1
  fi
  return 0
}

# ── Prerequisites ─────────────────────────────────────────────────────────────
echo ""
echo -e "${BOLD}StellarCred local dev${NC}"
echo -e "──────────────────────"

# Node
command -v node >/dev/null 2>&1 || fatal "node not found — install Node.js 20+: https://nodejs.org"
ok "node $(node --version)"

# pnpm (frontend)
command -v pnpm >/dev/null 2>&1 || fatal "pnpm not found — install: npm install -g pnpm@9"
ok "pnpm $(pnpm --version)"

# Frontend dependencies
[ -d "$ROOT/frontend/node_modules" ] || fatal \
  "Frontend dependencies not installed. Run:\n  cd frontend && pnpm install"
ok "frontend/node_modules present"

# Indexer dependencies + build
[ -d "$ROOT/services/indexer/node_modules" ] || fatal \
  "Indexer dependencies not installed. Run:\n  cd services/indexer && npm install"
ok "indexer/node_modules present"

# ── Port checks ───────────────────────────────────────────────────────────────
echo ""
info "Checking port availability..."

port_ok=true
check_port "$FRONTEND_PORT" "Next.js frontend" "PORT"      || port_ok=false
check_port "$INDEXER_PORT"  "Indexer service"  "INDEXER_PORT" || port_ok=false

if [ "$port_ok" = "false" ]; then
  fatal "One or more ports are already in use. See the messages above and re-run with the override variables set."
fi

ok "Port ${FRONTEND_PORT} is free  (frontend)"
ok "Port ${INDEXER_PORT} is free  (indexer)"

# ── Launch ────────────────────────────────────────────────────────────────────
echo ""
info "Starting services..."
echo ""

# Forward Ctrl-C to both children so they shut down cleanly.
_cleanup() {
  echo ""
  info "Shutting down..."
  kill "$FRONTEND_PID" "$INDEXER_PID" 2>/dev/null || true
  wait "$FRONTEND_PID" "$INDEXER_PID" 2>/dev/null || true
  echo -e "  ${GREEN}✓${NC} All processes stopped."
}
trap _cleanup INT TERM

# Start the Next.js frontend.
(
  cd "$ROOT/frontend"
  PORT="$FRONTEND_PORT" pnpm dev 2>&1 | sed "s/^/  ${BLUE}[frontend]${NC} /"
) &
FRONTEND_PID=$!

# Give the indexer time to read its .env, then start it.
# Build first if dist/index.js is missing.
(
  cd "$ROOT/services/indexer"
  if [ ! -f dist/index.js ]; then
    echo -e "  ${YELLOW}⚠${NC} Indexer not built — running npm run build first..."
    npm run build 2>&1 | sed "s/^/  ${BLUE}[indexer-build]${NC} /"
  fi
  PORT="$INDEXER_PORT" npm start 2>&1 | sed "s/^/  ${BLUE}[indexer]${NC} /"
) &
INDEXER_PID=$!

echo -e "  ${GREEN}✓${NC} Frontend:  http://localhost:${FRONTEND_PORT}"
echo -e "  ${GREEN}✓${NC} Indexer:   http://localhost:${INDEXER_PORT}/health"
echo ""
echo -e "  Press ${BOLD}Ctrl-C${NC} to stop both services."
echo ""

# Wait for either child to exit (error or Ctrl-C).
wait -n "$FRONTEND_PID" "$INDEXER_PID" 2>/dev/null || true
_cleanup
