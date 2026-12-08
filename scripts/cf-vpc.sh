#!/usr/bin/env bash
# Named Cloudflare Tunnel + Workers VPC helpers (#104, RUNNER_TUNNEL=named|auto). Owner has no domain, so the runner is
# reached by the Worker through a Workers VPC Service binding instead of a public hostname.
#
#   bash scripts/cf-vpc.sh ensure            find or create both tunnels + VPC Services; prints "<slot> <tunnel_id> <service_id>"
#   bash scripts/cf-vpc.sh lookup            same output, creates nothing (missing = "-")
#   bash scripts/cf-vpc.sh token <slot>      prints the tunnel's run token (slot: "default" or "h"); caller must mask it
#
# One tunnel per hand-over slot (default / h): two runners on ONE tunnel would be load-balanced replicas, but uploads and
# git sessions live on one runner only. VPC Service = http, ipv4 127.0.0.1, port VPC_PORT (8090 = the runner server).
# Needs CLOUDFLARE_API_TOKEN (Cloudflare Tunnel Edit + Connectivity Directory Admin; OWNER-STEPS Part G) and
# CLOUDFLARE_ACCOUNT_ID. Prints no token unless asked with `token`, and never prints response bodies.
# CF_API_BASE overrides the API address (tests only).
set -euo pipefail
shopt -s inherit_errexit  # a failed API call inside $(...) must stop the script, not print "-"
# #149: minimal images (UBI, Rocky, Alma, Fedora, CentOS Stream) have no jq; without this the first call failed with a
# misleading "GET /cfd_tunnel failed: ?".
command -v jq >/dev/null 2>&1 || { echo "cf-vpc: jq is required (Debian/Ubuntu: apt-get install jq; RHEL/Rocky/Alma/Fedora/CentOS: dnf install jq; macOS: brew install jq)" >&2; exit 127; }
command -v curl >/dev/null 2>&1 || { echo "cf-vpc: curl is required" >&2; exit 127; }
PREFIX=${VPC_PREFIX:-github-mcp-runner}
PORT=${VPC_PORT:-8090}
ACC=${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID missing}
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN missing}"
API="${CF_API_BASE:-https://api.cloudflare.com/client/v4}/accounts/$ACC"

cf() { # METHOD PATH [JSON] -> body on stdout; exits non-zero with the API error messages (never the body) on failure
  local out
  out=$(curl -sS --max-time 30 -X "$1" "$API$2" --oauth2-bearer "$CLOUDFLARE_API_TOKEN" \
    -H 'Content-Type: application/json' ${3:+--data "$3"} 2>/dev/null || echo '{"success":false,"errors":[{"message":"network error"}]}')
  if [ "$(printf '%s' "$out" | jq -r '.success // false' 2>/dev/null)" != "true" ]; then
    echo "cf-vpc: $1 ${2%%\?*} failed: $(printf '%s' "$out" | jq -c '[.errors[]?.message]' 2>/dev/null || echo '?')" >&2
    return 1
  fi
  printf '%s' "$out"
}
name_for() { [ "$1" = h ] && echo "$PREFIX-h" || echo "$PREFIX"; }

tunnel_id() { # NAME [create]
  local list id
  list=$(cf GET "/cfd_tunnel?name=$1&is_deleted=false&per_page=50") || exit 1
  id=$(printf '%s' "$list" | jq -r --arg n "$1" '[.result[] | select(.name == $n)][0].id // empty')
  if [ -z "$id" ] && [ "${2:-}" = create ]; then
    id=$(cf POST "/cfd_tunnel" "$(jq -nc --arg n "$1" '{name: $n, config_src: "cloudflare"}')" | jq -r '.result.id // empty') || exit 1
    [ -n "$id" ] || { echo "cf-vpc: tunnel $1 not created" >&2; exit 1; }
    echo "cf-vpc: created tunnel $1" >&2
  fi
  echo "$id"
}

svc_body() { jq -nc --arg n "$1" --arg t "$2" --argjson p "$PORT" \
  '{type: "http", name: $n, http_port: $p, host: {ipv4: "127.0.0.1", network: {tunnel_id: $t}}}'; }

service_id() { # NAME TUNNEL_ID [create]
  local list id cur
  list=$(cf GET "/connectivity/directory/services?per_page=100") || exit 1
  id=$(printf '%s' "$list" | jq -r --arg n "$1" '[.result[]? | select(.name == $n)][0] | (.service_id // .id // empty)')
  if [ -n "$id" ] && [ "${3:-}" = create ]; then
    # Keep the service pointed at the right tunnel and port (a re-created tunnel gets a new id).
    cur=$(printf '%s' "$list" | jq -c --arg n "$1" '[.result[]? | select(.name == $n)][0] | [(.host.network.tunnel_id // .host.resolver_network.tunnel_id), .host.ipv4, .http_port]')
    if [ "$cur" != "$(jq -nc --arg t "$2" --argjson p "$PORT" '[$t, "127.0.0.1", $p]')" ]; then
      cf PUT "/connectivity/directory/services/$id" "$(svc_body "$1" "$2")" > /dev/null || exit 1
      echo "cf-vpc: updated service $1" >&2
    fi
  fi
  if [ -z "$id" ] && [ "${3:-}" = create ]; then
    id=$(cf POST "/connectivity/directory/services" "$(svc_body "$1" "$2")" | jq -r '.result | (.service_id // .id // empty)') || exit 1
    [ -n "$id" ] || { echo "cf-vpc: service $1 not created" >&2; exit 1; }
    echo "cf-vpc: created service $1" >&2
  fi
  echo "$id"
}

case "${1:-}" in
  ensure|lookup)
    mode=$([ "$1" = ensure ] && echo create || echo "")
    for slot in default h; do
      n=$(name_for "$slot")
      t=$(tunnel_id "$n" $mode)
      s=""
      [ -z "$t" ] || s=$(service_id "$n" "$t" $mode)
      echo "$slot ${t:--} ${s:--}"
    done
    ;;
  token)
    n=$(name_for "${2:-default}")
    t=$(tunnel_id "$n")
    [ -n "$t" ] || { echo "cf-vpc: no tunnel $n (run: bash scripts/cf-vpc.sh ensure)" >&2; exit 1; }
    tok=$(cf GET "/cfd_tunnel/$t/token" | jq -r '.result // empty')
    [ -n "$tok" ] || { echo "cf-vpc: empty token for $n" >&2; exit 1; }
    printf '%s\n' "$tok"
    ;;
  *) echo "usage: cf-vpc.sh ensure | lookup | token <default|h>" >&2; exit 2;;
esac
