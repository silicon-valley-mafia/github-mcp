# TODO 376b step 2: git sessions as a separate unprivileged user (runner/git-user.mjs explains the command line).
# Sourced by run.sh before the server starts. GIT_SEPARATE_USER: on (default) | off. Never stops the runner: when a
# step or a proof fails, git runs as before and GIT_ISOLATION carries the reason (server_info, job warning).
setup_git_user() {
  local want u root me why=""
  want=$(printf '%s' "${GIT_SEPARATE_USER:-on}" | tr 'A-Z' 'a-z')
  u="${GIT_USER_NAME:-mcpgit}"
  root="${GIT_USER_ROOT:-/srv/mcp-git}"
  me=$(id -un)
  unset GIT_RUN_AS GIT_RUN_ROOT GIT_RUN_NODE GIT_RUN_EXEC
  if [ "$want" = "off" ]; then export GIT_ISOLATION="off (variable GIT_SEPARATE_USER=off)"; log "git sessions: separate user OFF (GIT_SEPARATE_USER=off)"; return 0; fi
  [ "$(uname -s)" = "Linux" ] || { export GIT_ISOLATION="off (not Linux)"; return 0; }
  sudo -n true 2>/dev/null || why="no passwordless sudo"
  if [ -z "$why" ] && ! command -v setfacl >/dev/null 2>&1; then
    sudo -n apt-get install -y -qq acl >/dev/null 2>&1 || true
    command -v setfacl >/dev/null 2>&1 || why="setfacl (package acl) missing"
  fi
  if [ -z "$why" ] && ! id -u "$u" >/dev/null 2>&1; then
    sudo -n useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --user-group "$u" 2>/dev/null || why="useradd $u failed"
  fi
  if [ -z "$why" ]; then
    { sudo -n mkdir -p "$root" && sudo -n chown "$u:$u" "$root" && sudo -n chmod 0770 "$root" &&
      sudo -n setfacl -m "u:$me:rwx,d:u:$me:rwx,d:u:$u:rwx,m::rwx,d:m::rwx" "$root"; } 2>/dev/null || why="session folder $root setup failed"
  fi
  # The helper git runs through (environment on stdin), root-owned so the git user can't change it.
  local wrap=/usr/local/lib/mcp-git/git-env-exec.mjs nodebin
  nodebin=$(command -v node 2>/dev/null || true)
  [ -z "$why" ] && [ -z "$nodebin" ] && why="node not found"
  if [ -z "$why" ]; then
    sudo -n install -D -m 0644 -o root -g root runner/git-credential.mjs /usr/local/lib/mcp-git/git-credential.mjs 2>/dev/null || why="could not install Git credential support"
    sudo -n install -D -m 0755 -o root -g root runner/git-env-exec.mjs "$wrap" 2>/dev/null || why="could not install $wrap"
  fi
  # The runner's home (workspace, RUNNER_TEMP) closed to other users.
  [ -z "$why" ] && { chmod o-rwx "$HOME" 2>/dev/null || why="could not close $HOME to other users"; }
  # Proofs: git runs as the user through the helper and gets exactly the environment we send (the same
  # GIT_CONFIG_* route for non-secret helper settings); the user can't read this job's environment or home; both users
  # can create, read and delete in the shared folder.
  if [ -z "$why" ]; then
    local got
    got=$(printf '%s' '{"args":["config","--get","probe.value"],"cwd":"/","timeoutMs":20000,"env":{"PATH":"/usr/bin:/bin","HOME":"/nonexistent","GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG_GLOBAL":"/dev/null","GIT_CONFIG_COUNT":"1","GIT_CONFIG_KEY_0":"probe.value","GIT_CONFIG_VALUE_0":"env-ok"}}' |
      sudo -n -u "$u" -- "$nodebin" "$wrap" 2>/dev/null || true)
    [ "$got" = "env-ok" ] || why="git as $u did not get its environment through $wrap (node $nodebin)"
  fi
  if [ -z "$why" ]; then
    if sudo -n -u "$u" -- cat "/proc/$$/environ" >/dev/null 2>&1; then why="$u can read the job environment"; fi
  fi
  if [ -z "$why" ]; then
    if sudo -n -u "$u" -- ls "$HOME" >/dev/null 2>&1; then why="$u can read $HOME"; fi
  fi
  if [ -z "$why" ]; then
    local t="$root/.probe-$$"
    { mkdir -m 0770 "$t" && sudo -n -u "$u" -- sh -c "mkdir '$t/g' && echo x > '$t/g/f'" && echo y > "$t/g/r" && cat "$t/g/f" >/dev/null &&
      sudo -n -u "$u" -- rm -f "$t/g/r" && rm -rf "$t"; } 2>/dev/null || { why="shared folder permissions do not work"; sudo -n rm -rf "$t" 2>/dev/null; }
  fi
  if [ -n "$why" ]; then
    export GIT_ISOLATION="off ($why)"
    log "git sessions: separate user NOT active - $why (git runs as $me, as before)"
    ann warning "git sessions not isolated" "$why; git runs as the runner user (GIT_SEPARATE_USER=off silences this)"
    return 0
  fi
  export GIT_RUN_AS="$u" GIT_RUN_ROOT="$root" GIT_RUN_NODE="$nodebin" GIT_RUN_EXEC="$wrap" GIT_ISOLATION="user $u"
  log "git sessions: run as user $u in $root (proofs passed: no access to the job environment or $HOME)"
}
