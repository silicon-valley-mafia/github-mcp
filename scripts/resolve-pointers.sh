#!/usr/bin/env bash
# custom GitHub MCP - where are the PRIVATE repositories? (TODO-6 #91 / #92)
# Resolves AUDIT_LOG_REPO and CONFIG_REPO for the workflow that calls it, in this order:
#   1. environment secret      (secrets.AUDIT_LOG_REPO / secrets.CONFIG_REPO of environment custom-github-mcp)
#   2. environment variable    (vars.AUDIT_LOG_REPO / vars.CONFIG_REPO)
#   3. TEMPORARY fallback: file pointers.env on the branch "pointers" of this repository (owner 2026-12-02: "till I add
#      the variables ... import from the temporary branch; once I add the secrets/variables you may fix it").
#      That branch is PUBLIC like this repo: it holds only owner/repo names, never a token. Remove step 3 (and the
#      branch) once the secrets or variables are set.
# Input env: SEC_AUDIT, VAR_AUDIT, SEC_CONFIG, VAR_CONFIG (from the workflow), GITHUB_REPOSITORY, GITHUB_ENV.
# Output (appended to GITHUB_ENV): PTR_AUDIT_LOG_REPO, PTR_CONFIG_REPO (empty = not configured anywhere).
# Prints only WHERE each value came from, never the value (values are also masked).
set -uo pipefail
POINTERS_BRANCH=${POINTERS_BRANCH:-pointers}
valid() { [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; }

FILE=""
fetch_file() {
  [ -n "$FILE" ] && return 0
  FILE=$(mktemp)
  curl -fsSL --max-time 20 "https://raw.githubusercontent.com/${GITHUB_REPOSITORY}/${POINTERS_BRANCH}/pointers.env" -o "$FILE" 2>/dev/null || : > "$FILE"
}
from_file() { # KEY
  fetch_file
  grep -E "^$1=" "$FILE" | tail -n 1 | cut -d= -f2- | tr -d '[:space:]'
}

for name in AUDIT_LOG_REPO CONFIG_REPO; do
  if [ "$name" = AUDIT_LOG_REPO ]; then sec=${SEC_AUDIT:-}; var=${VAR_AUDIT:-}; else sec=${SEC_CONFIG:-}; var=${VAR_CONFIG:-}; fi
  if [ -n "$sec" ]; then val=$sec; src="environment secret"
  elif [ -n "$var" ]; then val=$var; src="environment variable"
  else
    val=$(from_file "$name")
    if [ -n "$val" ]; then src="temporary branch '${POINTERS_BRANCH}' (pointers.env)"; else src="not set"; fi
  fi
  if [ -n "$val" ] && ! valid "$val"; then echo "$name from $src is not owner/repo; ignored"; val=""; src="invalid"; fi
  [ -n "$val" ] && echo "::add-mask::$val"
  echo "$name: $src"
  echo "PTR_${name}=${val}" >> "${GITHUB_ENV:-/dev/null}"
done
[ -n "$FILE" ] && rm -f "$FILE"
exit 0
