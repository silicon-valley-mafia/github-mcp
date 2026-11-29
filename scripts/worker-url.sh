#!/usr/bin/env bash
# Prints this deployment's Worker address: https://<worker name>.<account subdomain>.workers.dev
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. The Worker name comes from worker/wrangler.toml.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
name=$(sed -n 's/^name *= *"\(.*\)"/\1/p' "$here/../worker/wrangler.toml" | head -1)
sub=$(curl -fsS "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID:?}/workers/subdomain" \
  -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN:?}" | jq -r '.result.subdomain // empty')
if [ -z "$name" ] || [ -z "$sub" ]; then
  echo "could not work out the Worker URL (deploy first, or set the repository variable WORKER_URL)" >&2
  exit 1
fi
echo "https://$name.$sub.workers.dev"
