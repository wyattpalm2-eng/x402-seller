#!/usr/bin/env bash
# Run x402-seller on this Mac and keep the public address alive through a free Cloudflare quick tunnel.
#
#   ./scripts/run-on-mac.sh             # start server + tunnel + point the Worker at the tunnel
#   ./scripts/run-on-mac.sh --no-worker # start server + tunnel only (prints the tunnel URL)
#
# How it fits together: buyers and directories use the Worker address
# (https://x402-seller.<your-subdomain>.workers.dev, see src/origin.ts). The Worker forwards to
# ORIGIN (edge/wrangler.toml). A quick tunnel URL changes on every restart, so this script
# re-deploys the Worker with the new tunnel URL each time. The public address never changes.
#
# One-time setup (free, no card):
#   brew install cloudflared
#   npm install
#   npx wrangler login        # opens the browser; pick the Cloudflare account that owns the Worker
#
# Server settings (network, facilitator, receiving address) come from the same configuration the
# server already reads. Set them as you did for Render; this script does not touch them.
set -u
cd "$(dirname "$0")/.."

PORT="${PORT:-4021}"
UPDATE_WORKER=1
[ "${1:-}" = "--no-worker" ] && UPDATE_WORKER=0

command -v cloudflared >/dev/null || { echo "Missing cloudflared. Run: brew install cloudflared"; exit 1; }
command -v node >/dev/null || { echo "Missing node (needs >=20)."; exit 1; }
[ -d node_modules ] || { echo "Run 'npm install' once first."; exit 1; }

# No self-ping: that was only for Render's idle sleep, and the Mac is awake already.
unset PUBLIC_BASE_URL RENDER_EXTERNAL_URL

LOG_DIR="${TMPDIR:-/tmp}/x402-seller-mac"
mkdir -p "$LOG_DIR"
SERVER_PID=""; TUNNEL_PID=""
cleanup() { [ -n "$TUNNEL_PID" ] && kill "$TUNNEL_PID" 2>/dev/null; [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null; exit 0; }
trap cleanup INT TERM EXIT

# 1. Server (caffeinate keeps the Mac from idle-sleeping while this runs).
PORT="$PORT" caffeinate -i npm start >"$LOG_DIR/server.log" 2>&1 &
SERVER_PID=$!
echo "Starting server on :$PORT (log: $LOG_DIR/server.log)"
for _ in $(seq 1 60); do
  curl -s -o /dev/null --max-time 2 "http://localhost:$PORT/health" && break
  kill -0 "$SERVER_PID" 2>/dev/null || { echo "Server exited. See $LOG_DIR/server.log"; exit 1; }
  sleep 1
done
curl -s -o /dev/null --max-time 2 "http://localhost:$PORT/health" || { echo "Server not answering. See $LOG_DIR/server.log"; exit 1; }
echo "Server is up."

# 2. Tunnel, restarted if it drops. Each new URL is pushed to the Worker.
while true; do
  : >"$LOG_DIR/tunnel.log"
  cloudflared tunnel --no-autoupdate --url "http://localhost:$PORT" >"$LOG_DIR/tunnel.log" 2>&1 &
  TUNNEL_PID=$!
  URL=""
  for _ in $(seq 1 30); do
    URL="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG_DIR/tunnel.log" | head -1)"
    [ -n "$URL" ] && break
    sleep 1
  done
  if [ -z "$URL" ]; then echo "No tunnel URL yet, retrying (see $LOG_DIR/tunnel.log)"; kill "$TUNNEL_PID" 2>/dev/null; sleep 5; continue; fi
  echo "Tunnel: $URL"
  sleep 3 # let the tunnel edge register
  if [ "$UPDATE_WORKER" = 1 ]; then
    if npx --yes wrangler deploy --config edge/wrangler.toml --var "ORIGIN:$URL"; then
      echo "Worker now forwards to $URL"
    else
      echo "Worker deploy failed (run 'npx wrangler login' once). Tunnel stays up at $URL"
    fi
  fi
  echo "Check:  curl -i https://x402-seller.<your-subdomain>.workers.dev/price?symbol=BTC   (expect HTTP 402)"
  wait "$TUNNEL_PID"
  echo "Tunnel dropped, restarting in 5s..."; sleep 5
done
