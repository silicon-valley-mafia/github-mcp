# TODO 376b step 2: git sessions as a separate unprivileged user (runner/git-user.mjs explains the command line).
# Sourced by run.sh before the server starts. GIT_SEPARATE_USER: on (default) | off. Never stops the runner: when a
# step or a proof fails, git runs as before and GIT_ISOLATION carries the reason (server_info, job warning).
setup_git_user() {
  local want u root me why=""
  want=$(printf '%s' "${GIT_SEPARATE_USER:-on}" | tr 'A-Z' 'a-z')
  u="${GIT_USER_NAME:-mcpgit}"
  root="${GIT_USER_ROOT:-/srv/mcp-git}"
  me=$(id -un)
  unset GIT_RUN_AS GIT_RUN_ROOT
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
  # The runner's home (workspace, RUNNER_TEMP, uploads) closed to other users.
  [ -z "$why" ] && { chmod o-rwx "$HOME" 2>/dev/null || why="could not close $HOME to other users"; }
  # Proofs: git runs as the user and sudo -E keeps our variables; the user can't read this job's environment or home;
  # both users can create, read and delete in the shared folder.
  if [ -z "$why" ]; then
    sudo -n -u "$u" -- git --version >/dev/null 2>&1 || why="git does not run as $u"
  fi
  if [ -z "$why" ]; then
    ISO_PROBE=ok sudo -n -E -u "$u" -- sh -c 'test "$ISO_PROBE" = ok' 2>/dev/null || why="sudo -E does not keep the command's variables"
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
  export GIT_RUN_AS="$u" GIT_RUN_ROOT="$root" GIT_ISOLATION="user $u"
  log "git sessions: run as user $u in $root (proofs passed: no access to the job environment or $HOME)"
}
