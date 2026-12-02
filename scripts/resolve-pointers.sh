#!/usr/bin/env bash
# custom GitHub MCP - where are the PRIVATE repositories? (TODO-6 #91 / #92)
# Resolves AUDIT_LOG_REPO and CONFIG_REPO for the workflow that calls it, in this order:
#   1. environment secret      (secrets.AUDIT_LOG_REPO / secrets.CONFIG_REPO of environment custom-github-mcp)
#   2. environment variable    (vars.AUDIT_LOG_REPO / vars.CONFIG_REPO)
# The temporary public branch "pointers" fallback was retired on 2026-12-02 after the owner set both secrets.
# Input env: SEC_AUDIT, VAR_AUDIT, SEC_CONFIG, VAR_CONFIG (from the workflow), GITHUB_ENV.
# Output (appended to GITHUB_ENV): PTR_AUDIT_LOG_REPO, PTR_CONFIG_REPO (empty = not configured anywhere).
# Prints only WHERE each value came from, never the value (values are also masked).
set -uo pipefail
valid() { [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; }

for name in AUDIT_LOG_REPO CONFIG_REPO; do
  if [ "$name" = AUDIT_LOG_REPO ]; then sec=${SEC_AUDIT:-}; var=${VAR_AUDIT:-}; else sec=${SEC_CONFIG:-}; var=${VAR_CONFIG:-}; fi
  if [ -n "$sec" ]; then val=$sec; src="environment secret"
  elif [ -n "$var" ]; then val=$var; src="environment variable"
  else val=""; src="not set"
  fi
  if [ -n "$val" ] && ! valid "$val"; then echo "$name from $src is not owner/repo; ignored"; val=""; src="invalid"; fi
  [ -n "$val" ] && echo "::add-mask::$val"
  echo "$name: $src"
  echo "PTR_${name}=${val}" >> "${GITHUB_ENV:-/dev/null}"
done
exit 0
