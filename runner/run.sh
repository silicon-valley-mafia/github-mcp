#!/usr/bin/env bash
# custom GitHub MCP - runner job (started on demand by the Worker; stops after IDLE_MINUTES without requests).
# Public repo: logs are public. Never print the tunnel URL, tokens or file contents.
# Needs env: RUNNER_KEY, MCP_GH_PAT, WORKER_URL. Optional: IDLE_MINUTES (15), MAX_MINUTES (345),
# RUNNER_TUNNEL quick (default) | named | auto (#104; named = token file from the workflow step "Named tunnel token").
set -uo pipefail
T0=$(date +%s)
IDLE_MINUTES=${IDLE_MINUTES:-15}
GMS_VER="2.3.0"
GMS_SHA="c420926e6a59bf29b18eb80c36f0f48fafb733c3c008bb1d487c294f4d3c6fd7"
CF_VER="2026.11.2"
CF_SHA="56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf"
GMS_PORT=8082
AGG_PORT=8090
RUN_ID=${GITHUB_RUN_ID:-local}
REGISTERED=0
# Layout #95: "a" (the only runner, or layers 1+2 when split) or "b" (layers 3+4 when split). Same code either way;
# the role only decides which Worker slot this run fills (health key, register / unregister body).
ROLE=${RUNNER_ROLE:-a}
[ "$ROLE" = b ] || ROLE=a
HKEY=$([ "$ROLE" = b ] && echo runner_b || echo runner)

# #194: the same lines also go to runner-console.log; the server uploads its tail (with agg.log) to LOG_KEEP_REPO
# every LIVE_LOG_EVERY_MIN min and on stop, because a runner whose VM dies leaves an EMPTY GitHub log.
CONSOLE_LOG="$PWD/runner-console.log"
log() { local l; l="[$(date -u +%H:%M:%S) +$(( $(date +%s) - T0 ))s] $*"; echo "$l"; echo "$l" >> "$CONSOLE_LOG" 2>/dev/null || true; }
# ann LEVEL TITLE TEXT: a GitHub annotation, readable through the API (check-run annotations) even when the runner
# is down and reading its log would need the runner (TODO #86). One line, max 400 chars; masked values stay masked.
ann() { printf '::%s title=%s::%s\n' "$1" "$2" "$(printf '%s' "$3" | tr '\r\n' '  ' | cut -c1-400 | sed 's/%/%25/g')"; }
die() { log "ERROR: $*"; ann error "runner start failed" "$*"; exit 1; }
nap() { sleep "$1" & wait $! 2>/dev/null; }  # interruptible sleep: a trapped signal ends the wait at once
# Lifetime (#79 part 3): same rules as the admin page (runner/print-setting.mjs). HANDOVER_MINUTES before MAX_MINUTES a
# busy runner starts its successor (reason=handover, the other concurrency slot) and stops once the Worker routes to it.
MAX_MINUTES=$(node runner/print-setting.mjs MAX_MINUTES || echo 345)        # an invalid value: warning in the log
HANDOVER_MINUTES=$(node runner/print-setting.mjs HANDOVER_MINUTES || echo 15)
export MAX_MINUTES HANDOVER_MINUTES RUNNER_T0=$T0
[ -n "${RUNNER_KEY:-}" ] && [ -n "${MCP_GH_PAT:-}" ] && [ -n "${WORKER_URL:-}" ] || die "RUNNER_KEY, MCP_GH_PAT and WORKER_URL are required (environment custom-github-mcp)"
case "$WORKER_URL" in https://*) ;; *) die "WORKER_URL must start with https://";; esac
WORKER_URL=${WORKER_URL%/}

# 0. duplicate start? Calls that arrive together can each start a run; GitHub queues the extra one behind the live
#    runner. A wake-started run only continues if the Worker still shows a pending start ("starting"). Re-checked
#    for up to 60 s because Cloudflare KV can take that long to show a fresh value everywhere.
REASON=${RUN_REASON:-manual}
if [ "$REASON" = "wake" ]; then
  state=""
  for i in 1 2 3 4; do
    state=$(curl -sS -m 15 "$WORKER_URL/health" 2>/dev/null | jq -r --arg k "$HKEY" '.[$k] // empty' 2>/dev/null || true)
    [ -z "$state" ] || [ "$state" = "starting" ] && break
    [ "$i" -lt 4 ] && nap 20
  done
  if [ -n "$state" ] && [ "$state" != "starting" ]; then
    log "not needed: Worker shows runner ($ROLE) '$state' (another run served this wake); exiting"
    exit 0
  fi
fi

unregister() {
  [ "$REGISTERED" = 1 ] || return 0
  curl -sS -o /dev/null -w '%{http_code}' -X POST "$WORKER_URL/runner/unregister" \
    -H "X-Runner-Key: $RUNNER_KEY" -H 'Content-Type: application/json' \
    --data "{\"run_id\":\"$RUN_ID\",\"role\":\"$ROLE\"}" --max-time $([ "${CANCELLED:-0}" = 1 ] && echo 3 || echo 6) 2>/dev/null | sed 's/^/unregister HTTP /'; echo
  REGISTERED=0
}
# A wake-started run that fails before registering tells the Worker, so the next call starts a new runner at once.
report_failed_start() {
  [ "$REGISTERED" = 0 ] && [ "${REASON:-manual}" = wake ] || return 0
  curl -sS -o /dev/null -w '%{http_code}' -X POST "$WORKER_URL/runner/unregister" \
    -H "X-Runner-Key: $RUNNER_KEY" -H 'Content-Type: application/json' \
    --data "{\"run_id\":\"$RUN_ID\",\"role\":\"$ROLE\",\"failed_start\":true,\"started_at\":$(( T0 * 1000 ))}" --max-time 6 2>/dev/null | sed 's/^/failed start reported: HTTP /'; echo
}
# Stop the runner server first and WAIT for it: on SIGTERM it writes the last audit lines (up to
# AUDIT_SHUTDOWN_MS, default 20 s). Before 0.8.8 the script exited at once and GitHub killed the server mid-flush.
# Then the other processes, then the upload folder (exact-bytes pieces never outlive the runner).
AGG_PID=""
CANCELLED=0
stop_server() {
  [ -n "$AGG_PID" ] && kill -0 "$AGG_PID" 2>/dev/null || return 0
  kill -TERM "$AGG_PID" 2>/dev/null
  local limit=$(( ${AUDIT_SHUTDOWN_MS:-20000} / 1000 + 5 ))
  # Cancelled from GitHub: ~7.5 s from SIGINT to SIGTERM, then a hard kill. Keep inside that.
  [ "$CANCELLED" = 1 ] && limit=4
  for i in $(seq 1 "$limit"); do kill -0 "$AGG_PID" 2>/dev/null || return 0; sleep 1; done
  log "runner server still busy after ${limit}s; unresolved writes have unknown outcomes; verify before retrying"
  kill -KILL "$AGG_PID" 2>/dev/null
}
cleanup() {
  local rc=$?
  trap '' INT TERM   # a second signal (GitHub sends SIGTERM after SIGINT) must not cut the clean-up short
  [ "$rc" = 0 ] || report_failed_start
  unregister
  stop_server
  kill $(jobs -p) 2>/dev/null
  rm -rf "${UPLOAD_DIR:-/tmp/custom-mcp-uploads}" "${RUNNER_TEMP:-/tmp}/git-sessions" "${RUNNER_TEMP:-/tmp}/gh-cli" 2>/dev/null
  exit "$rc"
}
trap cleanup EXIT
# Cancel from the Actions UI / API: GitHub signals the step. Bash only runs traps once the foreground command ends,
# so before 0.8.8 a cancel during `sleep 20` killed the job with NO clean-up (seen live on run 41: no unregister,
# so the Worker kept routing to a dead tunnel and wake_runner said "up"; last audit lines lost).
# Now: long waits use nap (interruptible) and INT/TERM leave through the EXIT trap at once.
on_signal() { CANCELLED=1; log "stop signal received; cleaning up"; exit 130; }
trap on_signal INT TERM

# 1. tools (pinned + checksummed). Release downloads sometimes fail for a moment (seen live 2026-12-01: HTTP 618 from
#    the release CDN killed a wake-started runner, so the client waited for the next wake). Up to 5 tries with
#    2/4/8/16 s pauses; a file only counts when its checksum matches.
fetch_tool() { # url file sha name
  local i
  for i in 1 2 3 4 5; do
    if curl -fsSL --connect-timeout 15 --max-time 180 -o "$2" "$1" 2>/dev/null && echo "$3  $2" | sha256sum -c --status; then
      [ "$i" -gt 1 ] && log "$4: downloaded on try $i"
      return 0
    fi
    rm -f "$2"
    [ "$i" -lt 5 ] && { log "$4: download try $i failed; retrying"; nap $(( 1 << i )); }
  done
  return 1
}
mkdir -p bin
fetch_tool "https://github.com/github/github-mcp-server/releases/download/v${GMS_VER}/github-mcp-server_Linux_x86_64.tar.gz" gms.tgz "$GMS_SHA" github-mcp-server || die "download github-mcp-server (5 tries)"
tar -xzf gms.tgz -C bin github-mcp-server || die "untar"
fetch_tool "https://github.com/cloudflare/cloudflared/releases/download/${CF_VER}/cloudflared-linux-amd64" bin/cloudflared "$CF_SHA" cloudflared || die "download cloudflared (5 tries)"
chmod +x bin/github-mcp-server bin/cloudflared
log "tools ready (github-mcp-server ${GMS_VER}, cloudflared ${CF_VER})"

# 2. official server (local only) + our runner server
#    All official toolsets (this server = the official one + our tools on top). Write tools run directly
#    instead of opening an MCP Apps form (feature mcp_apps_disable_form_deferral); if this server version rejects
#    the flag, start without it.
export GITHUB_TOOLSETS="${GMS_TOOLSETS:-all}"
GMS_WATCH_DIR=$(mktemp -d) || die "cannot prepare official supervisor"
export GMS_WATCH_DIR
[ -d "$GMS_WATCH_DIR" ] || die "cannot prepare official supervisor"
gms_up() { for i in $(seq 1 30); do [ "$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$GMS_PORT/" || true)" != "000" ] && return 0; sleep 1; done; return 1; }
# #83 item 33: also ifc_labels (result._meta.ifc integrity/confidentiality labels) unless IFC_LABELS=off.
GMS_BASE_FEATURES="mcp_apps_disable_form_deferral"
[ "$(printf '%s' "${IFC_LABELS:-}" | tr '[:upper:]' '[:lower:]')" = "off" ] || GMS_BASE_FEATURES="$GMS_BASE_FEATURES,ifc_labels"
# F8: optional official tools (off by default in the binary) - same default list as extraFeatures() in aggregator.mjs.
GMS_EXTRA="$(printf '%s' "${GMS_EXTRA_FEATURES-issue_artifacts,pull_request_artifacts,file_blame,duplicate_detection}" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_,')"
GMS_FEATURES="$GMS_BASE_FEATURES"
case "$GMS_EXTRA" in ""|none) ;; *) GMS_FEATURES="$GMS_BASE_FEATURES,$GMS_EXTRA" ;; esac
start_gms() { # $1 = features ("" = none); 0 when the server answers
  if [ -n "$1" ]; then ./bin/github-mcp-server http --features "$1" > gms.log 2>&1 &
  else ./bin/github-mcp-server http > gms.log 2>&1 &
  fi
  GMS_PID=$!
  sleep 2
  if kill -0 "$GMS_PID" 2>/dev/null && gms_up; then
    GMS_WORKING=$1
    printf '%s\n' "$GMS_PID" > "$GMS_WATCH_DIR/pid.new" && mv "$GMS_WATCH_DIR/pid.new" "$GMS_WATCH_DIR/pid" || return 1
    return 0
  fi
  kill "$GMS_PID" 2>/dev/null || true
  return 1
}
# Fall back step by step: all features -> base features only (writes still run directly) -> none.
if start_gms "$GMS_FEATURES"; then log "official server features: $GMS_FEATURES"
elif [ "$GMS_FEATURES" != "$GMS_BASE_FEATURES" ] && { log "official server did not start with features $GMS_FEATURES; retrying with $GMS_BASE_FEATURES"; start_gms "$GMS_BASE_FEATURES"; }; then
  log "official server features: $GMS_BASE_FEATURES (optional ones refused)"
else
  log "official server did not start with the features flag; retrying without it"
  start_gms "" || { tail -c 400 gms.log; die "official server did not start"; }
fi
GMS_RESTARTS=0
watch_gms() {
  if kill -0 "$GMS_PID" 2>/dev/null && [ ! -f "$GMS_WATCH_DIR/restart" ]; then return 0; fi
  log "official server degraded; restarting the binary only (no request replay)"
  rm -f "$GMS_WATCH_DIR/pid" "$GMS_WATCH_DIR/restart"
  if kill -0 "$GMS_PID" 2>/dev/null && jobs -pr | grep -Fxq "$GMS_PID"; then
    kill -TERM "$GMS_PID" 2>/dev/null || true
    sleep 2
    if jobs -pr | grep -Fxq "$GMS_PID"; then kill -KILL "$GMS_PID" 2>/dev/null || true; fi
  fi
  wait "$GMS_PID" 2>/dev/null || true
  [ "$GMS_RESTARTS" -lt 5 ] || return 1
  GMS_RESTARTS=$((GMS_RESTARTS + 1))
  start_gms "$GMS_WORKING" || { log "official restart failed; will retry"; return 0; }
  log "official binary restarted ($GMS_RESTARTS/5)"
}
log "official server toolsets: $GITHUB_TOOLSETS"
# TODO 376b step 2: git sessions as a separate unprivileged user (runner/git-user.sh; GIT_SEPARATE_USER=off = off).
# shellcheck source=runner/git-user.sh
. runner/git-user.sh
setup_git_user || true
# supervise.mjs runs server.mjs and starts it again at once after a planned memory restart (#79 part 6).
RUNNER_LOG_FILES="$CONSOLE_LOG,$PWD/agg.log" GMS_URL="http://127.0.0.1:$GMS_PORT/" PORT=$AGG_PORT node runner/supervise.mjs > agg.log 2>&1 &
AGG_PID=$!
for i in $(seq 1 30); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' -H "X-Runner-Key: $RUNNER_KEY" "http://127.0.0.1:$AGG_PORT/status" || true)" = "200" ] && break
  sleep 1
done
[ "$(curl -s -o /dev/null -w '%{http_code}' -H "X-Runner-Key: $RUNNER_KEY" "http://127.0.0.1:$AGG_PORT/status" || true)" = "200" ] || { tail -c 400 agg.log; die "runner server did not start"; }
log "servers up"

# 3. Quick Tunnel to our server only (Host header rewritten, otherwise the local server answers 403), then
# 4. self-test through the tunnel, collecting the full tool list for the Worker's cache.
#    Quick Tunnels sometimes give no address or never answer, especially after several restarts in a few minutes
#    (TODO #86, seen twice on 2026-12-01: cloudflared exited within ~2 s three times in 13 s). Up to TUNNEL_TRIES
#    fresh tunnels with growing pauses (5, 10, 20, 30, 45 s ... ~2 min in total) before giving up; each failure
#    prints cloudflared's own error lines with every address blanked, so the reason is visible in the public log.
# 3a. Tunnel mode (#104), repository variable RUNNER_TUNNEL:
#   quick (default) = Quick Tunnel only (the steps below); named = named tunnel only, reached by the Worker through a
#   Workers VPC binding (no public address); auto = named first, Quick Tunnel when the named one fails or the Worker
#   refuses it. The named tunnel's run token comes from a file written (masked) by the workflow step "Named tunnel
#   token" and is deleted at once; cloudflared gets it through its environment only.
TUNNEL_MODE=$(printf '%s' "${RUNNER_TUNNEL:-quick}" | tr 'A-Z' 'a-z')
case "$TUNNEL_MODE" in quick|named|auto) ;; *) log "RUNNER_TUNNEL '$TUNNEL_MODE' is not quick/named/auto; using quick"; TUNNEL_MODE=quick;; esac
if [ "$ROLE" = b ] && [ "$TUNNEL_MODE" != quick ]; then log "runner B always uses a Quick Tunnel"; TUNNEL_MODE=quick; fi
TRANSPORT=quick
VPC_SLOT=$([ "${RUNNER_SLOT:-}" = h ] && echo h || echo "")
TOKEN_FILE=${NAMED_TUNNEL_TOKEN_FILE:-${RUNNER_TEMP:-/tmp}/named-tunnel.token}
NAMED_WHY=""
start_named() {
  [ -s "$TOKEN_FILE" ] || { NAMED_WHY="no tunnel token (workflow step 'Named tunnel token' wrote none)"; return 1; }
  # Read the token HERE, before starting cloudflared in the background: an expansion inside the background command
  # runs in the forked child, and the rm below won that race live (run 47132592495: cloudflared started without a token).
  local tok
  tok=$(cat "$TOKEN_FILE")
  rm -f "$TOKEN_FILE"
  TUNNEL_TOKEN="$tok" ./bin/cloudflared tunnel --no-autoupdate --protocol quic run > cf.log 2>&1 &
  CF_PID=$!
  tok=""
  for i in $(seq 1 45); do
    grep -q 'Registered tunnel connection' cf.log && return 0
    kill -0 "$CF_PID" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$CF_PID" 2>/dev/null; then NAMED_WHY="named tunnel did not connect in 45 s"
  else NAMED_WHY="cloudflared (named tunnel) exited at once"; fi
  why=$(cf_reason)
  [ -n "$why" ] && echo "$why"
  return 1
}
# The tool list for the Worker's cache, read locally (a named tunnel has no public address to test through; the
# Worker tests the VPC route itself when this runner registers).
local_tools() {
  code=$(curl -sS -o tools.json -w '%{http_code}' -X POST "http://127.0.0.1:$AGG_PORT/mcp" -H 'Content-Type: application/json' \
    -H "X-Runner-Key: $RUNNER_KEY" --max-time 25 --data "$LIST" 2>/dev/null || echo 000)
  [ "$code" = "200" ] && jq -e '.result.tools | length > 0' tools.json > /dev/null 2>&1
}
stop_tunnel() { [ -n "$CF_PID" ] && { kill "$CF_PID" 2>/dev/null; wait "$CF_PID" 2>/dev/null; }; CF_PID=""; }

TUNNEL_TRIES=${TUNNEL_TRIES:-6}
TUNNEL_WAITS=(5 10 20 30 45 60)
cf_reason() {
  grep -iE ' (ERR|error|failed)|429|too many|rate' cf.log 2>/dev/null | tail -n 3 \
    | sed -E 's#https?://[^ ]+#<address>#g; s#[a-z0-9-]+\.trycloudflare\.com#<address>#g; s#([0-9]{1,3}\.){3}[0-9]{1,3}#<ip>#g' \
    | cut -c1-240 | sed 's/^/  cloudflared: /'
}
LIST='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
CF_PID=""
URL=""
OK=0
code=000
start_tunnel() {
  ./bin/cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$AGG_PORT" --http-host-header "127.0.0.1:$AGG_PORT" > cf.log 2>&1 &
  CF_PID=$!
  URL=""
  for i in $(seq 1 60); do
    URL=$(grep -oE 'https://[a-z0-9]+(-[a-z0-9]+)+\.trycloudflare\.com' cf.log | grep -v '^https://api\.' | head -1 || true)
    [ -n "$URL" ] && break
    kill -0 "$CF_PID" 2>/dev/null || break
    sleep 1
  done
  [ -n "$URL" ] || return 1
  echo "::add-mask::$URL"
  echo "::add-mask::${URL#https://}"
  for i in $(seq 1 45); do grep -q 'Registered tunnel connection' cf.log && return 0; kill -0 "$CF_PID" 2>/dev/null || return 1; sleep 1; done
  return 1
}
self_test() {
  for i in $(seq 1 "$1"); do
    code=$(curl -sS -o tools.json -w '%{http_code}' -X POST "$URL/mcp" --doh-url https://1.1.1.1/dns-query \
      -H 'Content-Type: application/json' -H "X-Runner-Key: $RUNNER_KEY" --max-time 25 --data "$LIST" 2>/dev/null || echo 000)
    if [ "$code" = "200" ] && jq -e '.result.tools | length > 0' tools.json > /dev/null 2>&1; then return 0; fi
    sleep 3
  done
  return 1
}
quick_tunnel() {
OK=0
for t in $(seq 1 "$TUNNEL_TRIES"); do
  if start_tunnel; then
    log "tunnel registered (try $t/$TUNNEL_TRIES)"
    if self_test 20; then OK=1; break; fi
    log "self-test through the tunnel failed (try $t/$TUNNEL_TRIES, last HTTP $code)"
    ann warning "tunnel try $t/$TUNNEL_TRIES: self-test failed" "last HTTP $code"
  else
    log "no tunnel URL (try $t/$TUNNEL_TRIES)"
    why=$(cf_reason)
    [ -n "$why" ] && echo "$why"
    ann warning "tunnel try $t/$TUNNEL_TRIES: no URL" "${why:-cloudflared gave no address and no error line}"
  fi
  kill "$CF_PID" 2>/dev/null; wait "$CF_PID" 2>/dev/null
  if [ "$t" -lt "$TUNNEL_TRIES" ]; then
    w=${TUNNEL_WAITS[$(( t - 1 ))]:-60}
    log "next tunnel try in ${w}s"
    nap "$w"
  fi
done
[ "$OK" = 1 ]
}
if [ "$TUNNEL_MODE" != quick ]; then
  if start_named && local_tools; then
    TRANSPORT=vpc
    log "named tunnel connected (slot ${VPC_SLOT:-default}, $(grep -c 'Registered tunnel connection' cf.log) connections)"
  else
    [ -n "$NAMED_WHY" ] || NAMED_WHY="runner server did not list its tools (HTTP $code)"
    stop_tunnel
    [ "$TUNNEL_MODE" = named ] && die "RUNNER_TUNNEL=named: $NAMED_WHY"
    log "named tunnel not used ($NAMED_WHY); falling back to a Quick Tunnel"
    ann warning "named tunnel not used, Quick Tunnel instead" "$NAMED_WHY"
  fi
fi
[ "$TRANSPORT" = vpc ] || quick_tunnel || die "no working tunnel after $TUNNEL_TRIES tries (last HTTP $code)"
log "self-test ok: $(jq '.result.tools | length' tools.json) tools"
log "hosted GitHub MCP bridge: $(curl -s -H "X-Runner-Key: $RUNNER_KEY" "http://127.0.0.1:$AGG_PORT/status" | jq -r '.hosted // "?"')"

# 5. register with the Worker
#    vpc (#104): no address is sent; the Worker tests GET /status through its VPC binding first (HTTP 409 = no binding,
#    502 = route not working yet) and those are retried for ~40 s while the new connector spreads.
register_once() {
  # Re-discover locally on recovery, never publish a partial catalog over the last good one.
  if [ "${DROPPED:-0}" = 1 ]; then local_tools || { code=503; return 0; }; fi
  local pause_catalog
  for pause_catalog in 1 2 4; do
    jq -e '.result._meta.catalog_incomplete == true' tools.json >/dev/null 2>&1 || break
    sleep "$pause_catalog"
    local_tools || { code=503; return 0; }
  done
  if jq -e '.result._meta.catalog_incomplete == true' tools.json >/dev/null 2>&1; then
    echo '::warning::Incomplete tool discovery; preserving the existing Worker catalog until the next complete registration.'
  fi
  local retry_id
  retry_id=$(node -p 'require("node:crypto").randomUUID()') || return 1
  if [ "$TRANSPORT" = vpc ]; then
    jq -n --arg run "$RUN_ID" --arg role "$ROLE" --arg slot "$VPC_SLOT" --slurpfile t tools.json \
      '{transport:"vpc", slot:$slot, run_id:$run, role:$role, caps:["unwrap","tasks","files"], tools:(if $t[0].result._meta.catalog_incomplete then null else $t[0].result.tools end)} | with_entries(select(.value != null))' > register.json
  else
    jq -n --arg url "$URL" --arg run "$RUN_ID" --arg role "$ROLE" --slurpfile t tools.json '{url:$url, run_id:$run, role:$role, caps:["unwrap","tasks","files"], tools:(if $t[0].result._meta.catalog_incomplete then null else $t[0].result.tools end)} | with_entries(select(.value != null))' > register.json
  fi
  local tries=5 pause=3
  [ "$TRANSPORT" = vpc ] && { tries=8; pause=5; }
  for i in $(seq 1 "$tries"); do
    code=$(curl -sS -o reg.out -w '%{http_code}' -X POST "$WORKER_URL/runner/register" \
      -H "X-Runner-Key: $RUNNER_KEY" -H "X-Registration-Id: $retry_id" -H 'Content-Type: application/json' --data-binary @register.json --max-time 30 2>/dev/null || echo 000)
    [ "$code" = "200" ] && break
    [ "$TRANSPORT" = vpc ] && [ "$code" = 409 ] && break   # this Worker has no VPC binding: retrying will not help
    sleep "$pause"
  done
  rm -f register.json
}
register_once
if [ "$code" != "200" ] && [ "$TRANSPORT" = vpc ]; then
  why="Worker refused the named tunnel (HTTP $code: $(head -c 200 reg.out))"
  [ "$TUNNEL_MODE" = named ] && die "RUNNER_TUNNEL=named: $why"
  log "$why; falling back to a Quick Tunnel"
  ann warning "named tunnel refused, Quick Tunnel instead" "$why"
  stop_tunnel
  TRANSPORT=quick
  quick_tunnel || die "no working tunnel after $TUNNEL_TRIES tries (last HTTP $code)"
  register_once
fi
[ "$code" = "200" ] || die "Worker refused registration (HTTP $code: $(head -c 200 reg.out))"
REGISTERED=1
log "registered with the Worker as runner $ROLE via $([ "$TRANSPORT" = vpc ] && echo "named tunnel (slot ${VPC_SLOT:-default})" || echo "Quick Tunnel") ($(cat reg.out))"

# 6. watchdog: stop after IDLE_MINUTES without requests, or MAX_MINUTES total (before GitHub's 6 h cap).
#    Hand-over (#79 part 3): at MAX_MINUTES - HANDOVER_MINUTES start the next runner in the other concurrency slot; it
#    registers and the Worker routes new calls to it; this one sees another run_id in /health, keeps serving 30 s
#    (Worker instances cache the runner for up to 15 s), waits for running calls (max 120 s) and stops.
HANDOVER_AT=0
[ "$HANDOVER_MINUTES" -gt 0 ] 2>/dev/null && HANDOVER_AT=$(( (MAX_MINUTES - HANDOVER_MINUTES) * 60 ))
HANDED=0
NEW_RUN=""
handover_dispatch() {
  local slot=h; [ "${RUNNER_SLOT:-}" = h ] && slot=""
  local inputs code
  inputs=$(jq -nc --arg r "$ROLE" --arg s "$slot" '{reason:"handover", slot:$s} + (if $r == "b" then {role:"b"} else {} end)')
  code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "https://api.github.com/repos/${GITHUB_REPOSITORY:-}/actions/workflows/runner.yml/dispatches" \
    -H "Authorization: Bearer $MCP_GH_PAT" -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \
    --data "{\"ref\":\"main\",\"inputs\":$inputs}" --max-time 20 2>/dev/null || echo 000)
  if [ "$code" = 204 ] || [ "$code" = 200 ]; then log "hand-over: started the next runner (slot ${slot:-default}); serving until it takes over"; return 0; fi
  log "hand-over: could not start the next runner (HTTP $code); serving until ${MAX_MINUTES} min"
  return 1
}
# DROPPED=1: the Worker answered and has NO runner registered in this role (it dropped this one, e.g. after one failed
# forward - live 2026-12-09 07:43 UTC: the healthy runner sat unused for 15 min while wake runs queued behind it).
DROPPED=0
replaced() {
  local h cur ok
  # Only skip routine polls. Handover and dropped-registration recovery stay prompt.
  if [ "${HEALTH_LOOPS:-3}" = 9 ] && [ "${HANDED:-0}" = 0 ] && [ "${DROPPED:-0}" = 0 ] && [ $(( LOOP % 9 )) != 0 ]; then return 1; fi
  h=$(curl -sS -m 10 -H "X-Runner-Key: $RUNNER_KEY" -H "X-Runner-Poll: $HKEY" "$WORKER_URL/health" 2>/dev/null || true)
  ok=$(printf '%s' "$h" | jq -r '.ok // empty' 2>/dev/null || true)
  HEALTH_LOOPS=3
  if [ "$(printf '%s' "$h" | jq -r '.cf_quota_saver // false' 2>/dev/null)" = true ]; then HEALTH_LOOPS=9; fi
  cur=$(printf '%s' "$h" | jq -r --arg k "${HKEY}_run_id" '.[$k] // empty' 2>/dev/null || true)
  DROPPED=0
  if [ "$ok" = true ] && [ -z "$cur" ]; then DROPPED=1; return 1; fi
  if [ -n "$cur" ] && [ "$cur" != "$RUN_ID" ]; then NEW_RUN=$cur; return 0; fi
  return 1
}
# Register again when dropped (not while handing over: the next runner is about to take the slot anyway). The Worker
# then routes calls here again, and a wake run already queued for this slot exits at once when it starts (no pending
# start any more).
REREGISTERED=0
reregister_if_dropped() {
  [ "$DROPPED" = 1 ] && [ "$HANDED" != 1 ] || return 0
  log "the Worker had no runner registered (it dropped this one); registering again"
  register_once
  if [ "$code" = 200 ]; then DROPPED=0; REREGISTERED=$(( REREGISTERED + 1 )); log "registered again ($REREGISTERED so far)"; else log "registering again failed (HTTP $code)"; fi
}
drain() {
  nap 30
  local i f
  for i in $(seq 1 24); do
    f=$(curl -s --max-time 5 -H "X-Runner-Key: $RUNNER_KEY" "http://127.0.0.1:$AGG_PORT/status" | jq -r '.in_flight // 0' 2>/dev/null || echo unknown)
    [ "$f" = 0 ] && return 0
    nap 5
  done
  log "hand-over: calls still running after 120 s; unresolved writes have unknown outcomes; verify before retrying"
}
#    A dead tunnel or server is a failure: the run ends red (exit 1) so it is visible in the Actions list.
STOP_RC=0
LOOP=0
# >>> status-check (TODO 376b O1, gaOA01 review): one missed /status poll is not fatal. supervise.mjs restarts the
# server child on purpose (memory guard); a poll in that gap used to end the whole job. Now the job stops only after
# STATUS_MISSES checks in a row (default 3 = about 60 s). Sets IDLE; returns 0 ok, 1 missed (try again), 2 give up.
STATUS_MISSES=${STATUS_MISSES:-3}
case "$STATUS_MISSES" in ''|*[!0-9]*) STATUS_MISSES=3 ;; esac
[ "$STATUS_MISSES" -ge 1 ] || STATUS_MISSES=1
MISSED=0
status_check() {
  IDLE=$(curl -s -m 10 -H "X-Runner-Key: $RUNNER_KEY" "http://127.0.0.1:$AGG_PORT/status" | jq -r 'if (.in_flight // 0) > 0 then 0 else .idle_seconds // empty end' 2>/dev/null)
  if [ -n "$IDLE" ]; then MISSED=0; return 0; fi
  MISSED=$(( MISSED + 1 ))
  [ "$MISSED" -ge "$STATUS_MISSES" ] && return 2
  return 1
}
# <<< status-check
while true; do
  nap 20
  LOOP=$(( LOOP + 1 ))
  if ! kill -0 "$CF_PID" 2>/dev/null; then log "ERROR: tunnel process ended"; STOP_RC=1; break; fi
  if ! watch_gms; then
    echo '::error title=Official GitHub MCP unavailable::5 restarts exhausted. Check the official binary and gms.log before restarting the runner. Verify outstanding writes.'
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo '### Official GitHub MCP unavailable: 5 restarts exhausted. Verify outstanding writes before retrying.' >> "$GITHUB_STEP_SUMMARY"; fi
    STOP_RC=1; break
  fi
  status_check; SC=$?
  if [ "$SC" = 2 ]; then log "ERROR: runner server not answering ($MISSED status checks in a row)"; tail -c 400 agg.log | sed -E 's#https?://[^ ]+#<address>#g'; STOP_RC=1; break; fi
  if [ "$SC" = 1 ]; then log "runner server missed a status check ($MISSED of $STATUS_MISSES; a planned restart takes a few seconds); checking again in 20 s"; continue; fi
  idle=$IDLE
  # Reuse the normal other-slot dispatch and in-flight drain after rollover.
  if [ "$HANDED" = 0 ] && [ -f "${RUNNER_TEMP:-/tmp}/.storage-handover-$RUN_ID" ]; then
    HANDOVER_AT=1
  fi
  if [ "$idle" -ge $(( IDLE_MINUTES * 60 )) ]; then log "idle ${idle}s, stopping"; break; fi
  if [ "$HANDOVER_AT" -gt 0 ] && [ "$HANDED" = 0 ] && [ $(( $(date +%s) - T0 )) -ge "$HANDOVER_AT" ]; then
    if handover_dispatch; then HANDED=1; else HANDED=2; fi
  fi
  # Replaced by a hand-over this run started: check every 20 s. Replaced by one started by hand (gh workflow run
  # runner.yml -f reason=handover) or by another runner: check every minute (live 2026-12-05: without this the old run
  # kept its concurrency slot until the idle timeout, so the next hand-over into that slot stayed queued).
  if { [ "$HANDED" = 1 ] || [ $(( LOOP % 3 )) = 0 ]; } && replaced; then log "hand-over: run $NEW_RUN took over; draining"; drain; log "hand-over done; stopping"; break; fi
  reregister_if_dropped
  if [ $(( $(date +%s) - T0 )) -ge $(( MAX_MINUTES * 60 )) ]; then log "reached ${MAX_MINUTES} min, stopping (next call starts a new runner)"; break; fi
done
st=$(curl -s -H "X-Runner-Key: $RUNNER_KEY" "http://127.0.0.1:$AGG_PORT/status" || true)
reqs=$(printf '%s' "$st" | jq -r '.requests // "?"' 2>/dev/null || echo "?")
log "served $reqs requests"
# #172 (a): per-run summary, so the saved job log says what failed (tool names and counts only, no arguments).
printf '%s' "$st" | jq -r '.calls // empty | "tool calls: \(.calls) (\(.errors) errors, \(.refused) refused, \(.tools) tools); test calls: \(.test_calls.calls) (\(.test_calls.errors) deliberate errors)",
  (.top_errors[]? | "  \(.[0]): \(.[1]) errors, \(.[2]) refused of \(.[3]) calls\(if (.[4] // "") != "" then " [" + .[4] + "]" else "" end)")' 2>/dev/null | while IFS= read -r line; do log "$line"; done || true
exit "$STOP_RC"
