#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
export WRANGLER_SEND_METRICS=false CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false
export MCP_KEY=$(node -p 'crypto.randomUUID()')
export MCP_PC_TOKEN=$(node -p 'crypto.randomUUID()')
connections=$(node -e 'const hash=s=>crypto.createHash("sha256").update(s).digest("hex");console.log(JSON.stringify({home:{principal:hash(process.env.MCP_KEY).slice(0,16),sha256:hash(process.env.MCP_PC_TOKEN)}}))')
base=http://127.0.0.1:8798
pid=''
stop() {
  if [[ -n "$pid" ]]; then
    kill -TERM -- "-$pid" 2>/dev/null || true
    wait "$pid" || true
    pid=''
  fi
}
cleanup() {
  stop
  grep -E 'ERROR|Error:|exception' "$tmp/dev.log" | tail -20 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
start() {
  local boot=$1
  setsid npx --yes wrangler@4.169.1 dev --local --ip 127.0.0.1 --port 8798 --persist-to "$tmp/state" \
    --var "PROBE_BOOT:$boot" --var PC_PROVIDER:on --var PC_AUDIT_INBOX:on --var "MCP_KEY:$MCP_KEY" --var "PC_CONNECTIONS:$connections" >>"$tmp/dev.log" 2>&1 &
  pid=$!
  for i in $(seq 1 90); do
    kill -0 "$pid" 2>/dev/null || break
    if [[ $(curl -sf --max-time 2 "$base/boot" || true) == "$boot" ]]; then return 0; fi
    sleep 1
  done
  return 1
}
start first
timeout 180 node check.mjs
curl -fsS --max-time 30 "$base/inbox/write" >"$tmp/stream"
stop
start second
curl -fsS --max-time 15 --data-binary "@$tmp/stream" "$base/inbox/read" >"$tmp/report"
grep '^PASS inbox restart' "$tmp/report"
grep -Fx 'PASS v1.1 inbox fetch -> release -> refetch empty' "$tmp/report"
grep -Fx 'PASS inbox archive alarm retained sealed records on public target' "$tmp/report"
