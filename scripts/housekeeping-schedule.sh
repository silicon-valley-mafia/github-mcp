#!/usr/bin/env bash
# Weekly Actions housekeeping (the "schedule" trigger of .github/workflows/housekeeping.yml).
# Reads the repository variable HOUSEKEEPING_SCHEDULE (passed in as PLAN): one target per line,
#   owner/repo  [runs|logs_artifacts]  [keep_latest]  [dry]
# Defaults: mode runs, keep 5, real deletion (add "dry" to only report). Blank lines and "#" comments are skipped.
# No variable = nothing to do (exit 0). Each target is masked in the log (this repository is public).
# The client owns the retry pass and treats a clean cap as success. Never rerun
# an entire target here. Only invalid lines and actual failures fail the plan.
set -u
NODE_BIN="${HK_NODE:-node}"
plan="${PLAN:-}"
if [ -z "$(printf '%s' "$plan" | tr -d '[:space:]')" ]; then
  echo "HOUSEKEEPING_SCHEDULE is not set - nothing to clean."
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "Scheduled housekeeping: no HOUSEKEEPING_SCHEDULE variable, skipped." >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi
fail=0; failed_targets=0; n=0; lineno=0; live=false
while IFS= read -r raw || [ -n "$raw" ]; do
  lineno=$((lineno + 1))
  line="${raw%%#*}"
  line="${line//$'\r'/ }"
  # shellcheck disable=SC2086
  set -- $line
  [ $# -eq 0 ] && continue
  target="$1"; mode="${2:-runs}"; keep="${3:-5}"; dry="${4:-}"
  if ! printf '%s' "$target" | grep -Eq '^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$'; then
    echo "line $lineno: not owner/repo - skipped"; fail=1; continue
  fi
  echo "::add-mask::$target"
  echo "::add-mask::${target#*/}"
  case "$mode" in runs|logs_artifacts) ;; *) echo "line $lineno: mode must be runs or logs_artifacts"; fail=1; continue ;; esac
  if ! printf '%s' "$keep" | grep -Eq '^[0-9]{1,4}$'; then echo "line $lineno: keep_latest must be a number"; fail=1; continue; fi
  case "$dry" in "") dryrun=false ;; dry) dryrun=true ;; *) echo "line $lineno: 4th field must be empty or dry"; fail=1; continue ;; esac
  if [ $# -gt 4 ]; then echo "line $lineno: too many fields"; fail=1; continue; fi
  if [ "$dryrun" = false ]; then live=true; fi
  n=$((n + 1))
  echo "--- target $n (line $lineno): mode $mode, keep $keep, dry_run $dryrun"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "### Target $n" >> "$GITHUB_STEP_SUMMARY"; fi
  if ! TARGET="$target" MODE="$mode" KEEP="$keep" DRY_RUN="$dryrun" WORKFLOW="" "$NODE_BIN" runner/housekeeping.mjs </dev/null; then
    echo "target $n failed"; fail=1; failed_targets=$((failed_targets + 1))
  fi
done <<< "$plan"
summary="scheduled housekeeping: $n target(s), failed: $failed_targets"
echo "$summary"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "$summary" >> "$GITHUB_STEP_SUMMARY"; fi
if [ "$fail" = 0 ] && [ "${HK_WEEKLY_SUMMARY:-}" = true ]; then
  echo "live=$live" >> "$GITHUB_OUTPUT" || exit 1
fi
exit "$fail"
