#!/usr/bin/env bash
# custom GitHub MCP - end-to-end test, acting as an MCP client through the public Worker URL.
# Writes only to branch e2e-test of this repo (the workflow-guard probe targets a never-created branch of the throwaway repo). Records results (no secrets, no file contents) in e2e/result.json,
# which the workflow commits to that branch (never to main) and shows in the run summary.
# Needs: WORKER_URL, MCP_KEY, GITHUB_REPOSITORY(_OWNER) (set by GitHub Actions).
set -uo pipefail
W=${WORKER_URL:?WORKER_URL missing}
W=${W%/}
OWNER=${GITHUB_REPOSITORY_OWNER:?run inside GitHub Actions or set GITHUB_REPOSITORY_OWNER}
REPO=${GITHUB_REPOSITORY#*/}
BR=e2e-test
if [ -n "${E2E_LEDGER:-}" ]; then
  coproc LANE { node scripts/e2e-client.mjs smoke; }
  # Ordinary descriptors survive the $(tool ...) subshells.
  exec 7>&"${LANE[1]}" 8<&"${LANE[0]}"
fi
T0=$(date +%s)
mkdir -p e2e
declare -A R
R[started_utc]=$(date -u +%FT%TZ)
finish() {
  R[total_seconds]=$(( $(date +%s) - T0 ))
  local args=(); for k in "${!R[@]}"; do args+=(--arg "$k" "${R[$k]}"); done
  if [ -n "${E2E_LEDGER:-}" ]; then
    printf 'stop\n' >&7
    jq -n -S '$ARGS.named' "${args[@]}" | node scripts/e2e-client.mjs scrub > e2e/result.json
  else
    jq -n -S '$ARGS.named' "${args[@]}" > e2e/result.json
  fi
  cat e2e/result.json
}
trap finish EXIT
ID=0
# auth header kept in a file (curl -H @file); scheme word passed separately
: "${MCP_KEY:?MCP_KEY missing}"
if [ -z "${E2E_LEDGER:-}" ]; then
  KEY1=$(printf '%s' "$MCP_KEY" | tr ',\r\n\t' '    ' | awk '{print $1}')
  printf 'Authorization: %s %s\n' "Bearer" "$KEY1" > auth.hdr
fi
# rpc METHOD PARAMS_JSON -> stdout: response JSON (event-stream data lines unwrapped)
rpc() { printf '%s' "$2" > params.json; rpcf "$1" params.json; }
# rpcf METHOD PARAMS_FILE (for big arguments: a shell argument can't hold more than 128 KB)
rpcf() {
  ID=$((ID+1))
  jq -n --arg m "$1" --slurpfile p "$2" --argjson id "$ID" '{jsonrpc:"2.0", id:$id, method:$m, params:$p[0]}' > req.json
  if [ -n "${E2E_LEDGER:-}" ]; then
    : > resp.err
    : > resp.raw
    printf 'call\n' >&7 && read -r status <&8 || return 1
    printf '%s' "$status" > resp.code
  else
  curl -sS -X POST "$W/mcp" -H @auth.hdr -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' -H 'MCP-Protocol-Version: 2025-06-18' -H 'x-mcp-test: 1' \
    --data-binary @req.json --max-time 150 -o resp.raw -w '%{http_code}' > resp.code 2>resp.err || true
  fi
  if grep -q '^data:' resp.raw 2>/dev/null; then sed -n 's/^data: //p' resp.raw | tail -1; else cat resp.raw; fi
}
tool() { rpc tools/call "$(jq -n --arg n "$1" --argjson a "$2" '{name:$n, arguments:$a}')"; }
tool_text() { jq -r '.result.content[0].text // .error.message // "no result"'; }
is_err() { jq -r '(.result.isError // false) or (.error != null)'; }

# 1. public checks
[ -z "${E2E_LEDGER:-}" ] || printf 'worker\nworker\n' >> "$E2E_LEDGER"
R[health]=$(curl -s -m 20 "$W/health" | jq -c '{ok, runner, tools_cached, configured}' 2>/dev/null || echo "unreachable")
R[unauth_status]=$(curl -s -o /dev/null -w '%{http_code}' -m 20 -X POST "$W/mcp" -H 'Content-Type: application/json' -H 'x-mcp-test: 1' --data '{"jsonrpc":"2.0","id":1,"method":"ping"}')

# 2. handshake (answered by the Worker even while the runner sleeps)
init=$(rpc initialize '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"e2e","version":"1"}}')
R[initialize]=$(echo "$init" | jq -c '{v: .result.protocolVersion, name: .result.serverInfo.name}' 2>/dev/null || echo "bad json")
R[initialize_http]="$(cat resp.code) $(head -c 160 resp.raw | tr -d '\n')"
R[tools_before_runner]=$(rpc tools/list '{}' | jq '.result.tools | length' 2>/dev/null || echo "?")

# 3. first real call: wakes the runner; retry like an agent would until it answers
t=$(date +%s); out=""
for i in $(seq 1 20); do
  out=$(tool get_me '{}')
  if [ "$(echo "$out" | is_err)" = "false" ]; then break; fi
  R[wake_last_message]="http $(cat resp.code): $(echo "$out" | tool_text 2>/dev/null | head -c 160) $(head -c 100 resp.err)"
  sleep 15
done
R[get_me_ok]=$(echo "$out" | is_err | sed 's/false/yes/;s/true/no/')
R[get_me_login]=$(echo "$out" | tool_text | jq -r '.login // empty' 2>/dev/null | head -c 60)
R[seconds_until_runner_answered]=$(( $(date +%s) - t ))
R[tools_after_runner]=$(rpc tools/list '{}' | jq '.result.tools | length' 2>/dev/null || echo "?")
[ -z "${E2E_LEDGER:-}" ] || echo worker >> "$E2E_LEDGER"
R[health_after]=$(curl -s -m 20 "$W/health" | jq -c '{runner, tools_cached}' 2>/dev/null)
rpc tools/list '{}' > tools_now.json
R[hosted_only_present]=$(jq -c '[.result.tools[].name | select(. == "create_pull_request_with_copilot" or . == "get_copilot_space" or . == "list_copilot_spaces" or . == "github_support_docs_search")]' tools_now.json 2>/dev/null)
out=$(tool github_support_docs_search '{"query":"How do I re-run a failed GitHub Actions workflow?"}')
R[hosted_call_ok]=$(echo "$out" | is_err | sed 's/false/yes/;s/true/no/')
R[hosted_call_text]=$(echo "$out" | tool_text | tr '\n' ' ' | head -c 160)

# 4. write_binary small (NUL + high bytes), read back exactly
head -c 3000 /dev/urandom > small.bin; printf '\x00\xff\x00' >> small.bin
S1=$(sha256sum small.bin | cut -d' ' -f1)
out=$(tool write_binary "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR --arg c "$(base64 -w0 small.bin)" --arg h "$S1" \
  '{owner:$o, repo:$r, branch:$b, path:"e2e/small.bin", message:"e2e: small binary", content_base64:$c, expected_sha256:$h}')")
R[write_small]=$(echo "$out" | tool_text | jq -c '{written, bytes, sha256_match}' 2>/dev/null || echo "$out" | tool_text | head -c 200)
out=$(tool read_file_any_size "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR '{owner:$o, repo:$r, path:"e2e/small.bin", ref:$b, as:"base64"}')")
echo "$out" | tool_text | jq -r '.content_base64 // empty' | base64 -d > small.back 2>/dev/null
R[read_small_identical]=$([ "$(sha256sum small.back | cut -d' ' -f1)" = "$S1" ] && echo yes || echo no)

# 5. write_binary over 1 MiB in one call, then facts + a slice
head -c 1300000 /dev/urandom > big.bin
S2=$(sha256sum big.bin | cut -d' ' -f1)
jq -n --arg o $OWNER --arg r $REPO --arg b $BR --rawfile c <(base64 -w0 big.bin) --arg h "$S2" \
  '{name:"write_binary", arguments:{owner:$o, repo:$r, branch:$b, path:"e2e/big.bin", message:"e2e: 1.3 MB binary", content_base64:$c, expected_sha256:$h}}' > bigparams.json
out=$(rpcf tools/call bigparams.json)
R[write_big]=$(echo "$out" | tool_text | jq -c '{written, bytes, sha256_match}' 2>/dev/null || echo "$out" | tool_text | head -c 200)
out=$(tool read_file_any_size "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR '{owner:$o, repo:$r, path:"e2e/big.bin", ref:$b, as:"none"}')")
R[read_big_facts]=$(echo "$out" | tool_text | jq -c --arg h "$S2" '{size, over_1mib, sha256_ok: (.sha256 == $h)}' 2>/dev/null || echo "$out" | tool_text | head -c 200)
out=$(tool read_file_any_size "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR '{owner:$o, repo:$r, path:"e2e/big.bin", ref:$b, offset:1200000, length:5000, as:"base64"}')")
R[read_big_slice_identical]=$([ "$(echo "$out" | tool_text | jq -r '.content_base64 // empty' | base64 -d | sha256sum | cut -d' ' -f1)" = "$(tail -c +1200001 big.bin | head -c 5000 | sha256sum | cut -d' ' -f1)" ] && echo yes || echo no)

# 6. chunked upload (3,600-character pieces, as clients with small argument limits send them) -> write_binary(upload_id)
head -c 9000 /dev/urandom > chunked.bin
S3=$(sha256sum chunked.bin | cut -d' ' -f1)
base64 -w0 chunked.bin | fold -w 3600 > pieces.txt
UP=""; seq=0
while read -r piece || [ -n "$piece" ]; do
  if [ -z "$UP" ]; then a=$(jq -n --arg d "$piece" '{seq:0, data_base64:$d}'); else a=$(jq -n --arg u "$UP" --argjson s $seq --arg d "$piece" '{upload_id:$u, seq:$s, data_base64:$d}'); fi
  UP=$(tool upload_chunk "$a" | tool_text | jq -r '.upload_id // empty' 2>/dev/null)
  seq=$((seq+1))
done < pieces.txt
R[chunks_sent]=$seq
out=$(tool write_binary "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR --arg u "$UP" --arg h "$S3" '{owner:$o, repo:$r, branch:$b, path:"e2e/chunked.bin", message:"e2e: chunked", upload_id:$u, expected_sha256:$h}')")
R[write_chunked]=$(echo "$out" | tool_text | jq -c '{written, bytes, sha256_match}' 2>/dev/null || echo "$out" | tool_text | head -c 200)

# 7. append_text twice + commit_files (text + delete) in one commit
for n in 1 2; do tool append_text "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR --arg t "line $n" '{owner:$o, repo:$r, branch:$b, path:"e2e/log.md", message:"e2e: append", text:$t}')" > /dev/null; done
out=$(tool read_file_any_size "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR '{owner:$o, repo:$r, path:"e2e/log.md", ref:$b}')")
R[append_tail]=$(echo "$out" | tool_text | jq -r '.text // empty' | tail -2 | tr '\n' '|')
out=$(tool commit_files "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR '{owner:$o, repo:$r, branch:$b, message:"e2e: cleanup", files:[{path:"e2e/note.md", text:"e2e ok\n"}, {path:"e2e/big.bin", delete:true}, {path:"e2e/small.bin", delete:true}, {path:"e2e/chunked.bin", delete:true}]}')")
R[commit_files]=$(echo "$out" | tool_text | jq -c '{written, deleted: (.deleted | length), not_found}' 2>/dev/null || echo "$out" | tool_text | head -c 200)
# deleting an absent path must not fail
out=$(tool commit_files "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR '{owner:$o, repo:$r, branch:$b, message:"e2e: absent delete", files:[{path:"e2e/never-existed.bin", delete:true}]}')")
R[delete_absent]=$(echo "$out" | tool_text | jq -c '{written, not_found}' 2>/dev/null || echo "$out" | tool_text | head -c 200)

# 8. guards: workflows path refused, other owner refused.
# The workflow probe goes to the THROWAWAY repo on a branch that is never created: e2e runs with the FIRST key of MCP_KEY,
# and that connection may be allowed to write workflows (admin page -> workflows). This script did not send x-mcp-test: 1,
# so the old probe really committed .github/workflows/x.yml to e2e-test (run 48913353491, 2026-12-12). Now every call
# sends x-mcp-test: 1 (test calls never get workflow writes). A refusal proves the guard; if it were ever off the write
# still fails (no such branch), so nothing is written.
SB=${E2E_SANDBOX_REPO:-mcp-tool-sandbox}
R[guard_workflows_repo]=$SB
out=$(tool write_binary "$(jq -n --arg o $OWNER --arg r $SB '{owner:$o, repo:$r, branch:"e2e-guard-never-created", path:".github/workflows/x.yml", message:"x", content_base64:"AAAA"}')")
R[guard_workflows]=$(echo "$out" | tool_text | grep -q 'refused' && echo refused || echo "NOT refused")
out=$(tool list_files '{"owner":"github","repo":"docs","path":"content"}')
R[guard_owner]=$(echo "$out" | tool_text | grep -q 'not allowed' && echo refused || echo "NOT refused")
out=$(tool list_files "$(jq -n --arg o $OWNER --arg r $REPO --arg b $BR '{owner:$o, repo:$r, path:"e2e", ref:$b}')")
R[list_e2e]=$(echo "$out" | tool_text | jq -c '[.files[].path]' 2>/dev/null | head -c 200)

ok=yes
for k in read_small_identical read_big_slice_identical get_me_ok hosted_call_ok; do [ "${R[$k]}" = "yes" ] || ok=no; done
echo "${R[write_small]}${R[write_big]}${R[write_chunked]}${R[commit_files]}" | grep -q '"written":false\|null' && ok=no
echo "${R[commit_files]}" | grep -q '"written":true' || ok=no
[ "${R[guard_workflows]}" = refused ] && [ "${R[guard_owner]}" = refused ] || ok=no
R[result]=$([ "$ok" = yes ] && echo PASS || echo FAIL)
[ "$ok" = yes ]
