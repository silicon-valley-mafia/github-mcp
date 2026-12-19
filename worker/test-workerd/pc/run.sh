#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
export WRANGLER_SEND_METRICS=false CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false
export MCP_KEY=$(node -p 'crypto.randomUUID()')
export MCP_PC_TOKEN=$(node -p 'crypto.randomUUID()')
connections=$(node -e 'const hash=s=>crypto.createHash("sha256").update(s).digest("hex");console.log(JSON.stringify({home:{principal:hash(process.env.MCP_KEY).slice(0,16),sha256:hash(process.env.MCP_PC_TOKEN)}}))')
setsid npx --yes wrangler@4.169.1 dev --local --ip 127.0.0.1 --port 8798 --persist-to "$tmp/state" \
  --var PC_PROVIDER:on --var "MCP_KEY:$MCP_KEY" --var "PC_CONNECTIONS:$connections" >"$tmp/dev.log" 2>&1 &
pid=$!
cleanup() {
  kill -TERM -- "-$pid" 2>/dev/null || true
  wait "$pid" || true
  rm -rf "$tmp"
}
trap cleanup EXIT
for i in $(seq 1 90); do
  kill -0 "$pid" 2>/dev/null || break
  if [[ $(curl -sf --max-time 2 http://127.0.0.1:8798/ready || true) == local-pc-w1 ]]; then
    if timeout 180 node check.mjs; then exit 0; fi
    break
  fi
  sleep 1
done
grep -E 'ERROR|Error:|exception' "$tmp/dev.log" | tail -20 || true
exit 1
