#!/usr/bin/env bash
# ops: profiles backups (profiles-backups.yml). Inputs from the environment: OP, ARG, PARTS, PTR_CONFIG_REPO,
# CONFIG_TOKEN_IN (else MCP_GH_PAT), WORKER_URL, RUNNER_KEY. Prints no profile data and never the config repo name.
set -euo pipefail
if [ -z "${PTR_CONFIG_REPO:-}" ]; then echo "::error::CONFIG_REPO not set anywhere: no backups possible."; exit 1; fi
repo="$PTR_CONFIG_REPO"
echo "::add-mask::$repo"
tok="${CONFIG_TOKEN_IN:-$MCP_GH_PAT}"
name_re='^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$'
op="${OP:-catalog}"; arg="${ARG:-}"; parts="${PARTS:-profiles,settings,tokens,connect}"
case "$op" in
  save|delete) { [[ "$arg" =~ $name_re ]] && [[ "$arg" != *..* ]]; } || { echo "::error::bad name"; exit 1; } ;;
  restore|preview)
    ok=0
    [ "$arg" = latest ] && ok=1
    if [[ "$arg" == save:* ]]; then n="${arg#save:}"; [[ "$n" =~ $name_re ]] && [[ "$n" != *..* ]] && ok=1; fi
    [[ "$arg" =~ ^commit:[a-f0-9]{40}$ ]] && ok=1
    [ "$ok" = 1 ] || { echo "::error::bad restore source"; exit 1; } ;;
  catalog) arg="" ;;
  *) echo "::error::op must be save, delete, preview, restore or catalog"; exit 1 ;;
esac
[[ "$parts" =~ ^[a-z,]{1,60}$ ]] || { echo "::error::bad parts"; exit 1; }

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cd "$work"
b64=$(printf 'x-access-token:%s' "$tok" | base64 -w0)
echo "::add-mask::$b64"
if ! git -c http.extraheader="AUTHORIZATION: basic $b64" clone -q --filter=blob:none "https://github.com/$repo.git" cfg 2>/dev/null; then
  echo "::error::could not clone the config repo with CONFIG_TOKEN / MCP_GH_PAT"; exit 1
fi
cd cfg
# kept in the throw-away clone's config so lazy blob fetches (partial clone) are authenticated too
git config http.extraheader "AUTHORIZATION: basic $b64"
git config user.name "github-mcp backups"; git config user.email "github-mcp-backups@users.noreply.github.com"
branch=$(git rev-parse --abbrev-ref HEAD)

post() { # $1 = JSON file; prints the HTTP code, answer in $work/post.out
  curl -sS -o "$work/post.out" -w '%{http_code}' -X POST "$WORKER_URL/admin/control" -H "x-runner-key: $RUNNER_KEY" \
    -H 'content-type: application/json' --data @"$1"
}
result_ok=true; result_detail=""
push_retry() { # another writer (snapshot run, other save) may land in between: rebase and retry
  for i in 1 2 3 4 5; do
    if git push -q origin "HEAD:$branch" 2>/dev/null; then return 0; fi
    git pull -q --rebase origin "$branch" 2>/dev/null || true
    sleep $((i * 2))
  done
  return 1
}

case "$op" in
  save)
    echo '{"action":"export_profiles"}' > "$work/q.json"
    code=$(post "$work/q.json")
    if [ "$code" != 200 ] || [ "$(jq -r '.ok' "$work/post.out")" != true ]; then echo "::error::export failed (HTTP $code)"; exit 1; fi
    d="profiles/saves/$arg"; mkdir -p "$d"
    for f in profiles settings tokens connect; do jq -S ".$f // {}" "$work/post.out" > "$d/$f.json"; done
    rm -f "$work/post.out"
    n=$(jq '.connections | length' "$d/profiles.json")
    jq -n --arg name "$arg" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson n "$n" '{name:$name, at:$at, connections:$n}' > "$d/meta.json"
    git add "$d"
    git commit -q -m "profiles: named save $arg ($n connection(s))"
    if push_retry; then result_detail="saved as $arg ($n connection(s))"; else result_ok=false; result_detail="save $arg: push failed"; fi ;;
  delete)
    d="profiles/saves/$arg"
    if [ -d "$d" ]; then
      git rm -q -r "$d"; git commit -q -m "profiles: delete named save $arg"
      if push_retry; then result_detail="deleted $arg"; else result_ok=false; result_detail="delete $arg: push failed"; fi
    else result_detail="no save named $arg (already gone)"; fi ;;
  restore|preview) # G15b: preview = the same read sent with dry_run: true (the Worker writes nothing but the preview)
    case "$arg" in
      latest) ref=HEAD; dir=profiles ;;
      save:*) ref=HEAD; dir="profiles/saves/${arg#save:}" ;;
      commit:*) ref="${arg#commit:}"; dir=profiles
        git cat-file -e "$ref^{commit}" 2>/dev/null || git fetch -q origin "$ref" 2>/dev/null || true ;;
    esac
    if ! git cat-file -e "$ref:$dir/profiles.json" 2>/dev/null; then
      result_ok=false; result_detail="restore $arg: backup not found"
    else
      for f in profiles settings tokens connect; do
        if git cat-file -e "$ref:$dir/$f.json" 2>/dev/null; then git show "$ref:$dir/$f.json" > "$work/$f.json"; else echo null > "$work/$f.json"; fi
      done
      jq -n --arg from "$arg" --arg parts "$parts" --argjson dry "$([ "$op" = preview ] && echo true || echo false)" --slurpfile p "$work/profiles.json" --slurpfile s "$work/settings.json" \
        --slurpfile t "$work/tokens.json" --slurpfile c "$work/connect.json" \
        '{action:"restore_state", from:$from, parts:$parts, dry_run:$dry, profiles:$p[0], settings:$s[0], tokens:$t[0], connect:$c[0]}' > "$work/q.json"
      rm -f "$work/profiles.json" "$work/settings.json" "$work/tokens.json" "$work/connect.json"
      code=$(post "$work/q.json"); rm -f "$work/q.json"
      if [ "$code" != 200 ] || [ "$(jq -r '.ok' "$work/post.out" 2>/dev/null)" != true ]; then
        result_ok=false; result_detail="restore $arg: the Worker answered HTTP $code $(jq -r '.error // empty' "$work/post.out" 2>/dev/null | head -c 200)"
      else
        np=$(jq '.problems | length' "$work/post.out")
        echo "### ${op^} from $arg: parts $(jq -r '.parts | join(", ")' "$work/post.out"); $np problem(s) (details on the admin page)" >> "$GITHUB_STEP_SUMMARY"
        result_detail=""   # the Worker stored its own result (KV profiles_backups.last)
      fi
      rm -f "$work/post.out"
    fi ;;
esac

# Catalog: named saves (their meta.json) + the last 30 snapshot commits of the top-level profiles/*.json.
saves=$({ for m in profiles/saves/*/meta.json; do if [ -f "$m" ]; then cat "$m"; fi; done; } | jq -s '.')
versions=$(git log -n 30 --format='%H%x09%cI%x09%s' -- profiles/profiles.json profiles/settings.json profiles/tokens.json profiles/connect.json \
  | jq -R -s 'split("\n") | map(select(length > 0) | split("\t") | {sha: .[0], at: .[1], message: (.[2:] | join(" "))})')
if [ -n "$result_detail" ]; then
  jq -n --argjson s "$saves" --argjson v "$versions" --arg op "$op" --arg arg "$arg" --argjson ok "$result_ok" --arg d "$result_detail" \
    '{action:"backups_catalog", saves:$s, versions:$v, result:{op:$op, arg:$arg, ok:$ok, detail:$d}}' > "$work/q.json"
else
  jq -n --argjson s "$saves" --argjson v "$versions" '{action:"backups_catalog", saves:$s, versions:$v}' > "$work/q.json"
fi
code=$(post "$work/q.json"); rm -f "$work/q.json" "$work/post.out"
[ "$code" = 200 ] || { echo "::error::catalog not accepted by the Worker (HTTP $code)"; exit 1; }
echo "### Backups: op $op done; $(echo "$saves" | jq length) named save(s), $(echo "$versions" | jq length) recent version(s); config repo not shown" >> "$GITHUB_STEP_SUMMARY"
[ "$result_ok" = true ] || { echo "::error::$result_detail"; exit 1; }
