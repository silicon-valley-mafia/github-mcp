# Platform end-to-end run - 2026-12-08 (TODO #149)

Workflow `.github/workflows/platform-e2e.yml` (PR #202, main `1965b42a`). It runs on dispatch, weekly (Monday 02:17 UTC) and on PRs touching itself, `scripts/e2e-local.mjs` or `scripts/cf-vpc.sh`.

Each job:
1. runs the full test suite (Worker + runner, 978 tests);
2. copies the tree into a path with spaces + Unicode and re-runs the local/paths tests (host jobs only);
3. runs `scripts/e2e-local.mjs` in stdio and localhost-HTTP mode, with live read-only calls on the job token (28 checks).

## Result (run on PR head `d3114663`)

| Platform | Arch | Node 20 | Node 22 |
|---|---|---|---|
| ubuntu-24.04 | x64 | PASS | PASS |
| ubuntu-24.04-arm | arm64 | PASS | PASS |
| windows-2025 | x64 | PASS | PASS |
| windows-2022 | x64 | PASS | PASS |
| windows-11-arm | arm64 | PASS | PASS |
| macos-15 | arm64 (Apple Silicon) | PASS | PASS |
| macos-26 | arm64 (Apple Silicon) | PASS | PASS |
| macos-15-intel | x64 | PASS | PASS |
| macos-26-intel | x64 | PASS | PASS |

| RHEL family (container on ubuntu-24.04, Node + git + jq from dnf) | Result |
|---|---|
| RHEL 9 (UBI 9) | PASS |
| RHEL 8 (UBI 8), Node 20 stream | PASS (977 pass / 1 skip / 0 fail; e2e-local 28/28) |
| Rocky Linux 9 | PASS |
| AlmaLinux 9 | PASS |
| Fedora (latest) | PASS |
| CentOS Stream 9 | PASS |
| CentOS Stream 10 | PASS |

Not tested anywhere here: SELinux enforcing, firewalld and the systemd unit. Containers can't test them, and there's no real RHEL host (owner ruling 2026-12-06).

## Bug found and fixed

**`scripts/cf-vpc.sh` without `jq`** (first run: all 7 RHEL-family containers red).

- The minimal images ship no `jq`. The script then failed on its first API call with the misleading `cf-vpc: GET /cfd_tunnel failed: ?`.
- Ubuntu runners have `jq` preinstalled, so earlier CI never saw it.
- Fix: the script now checks for `jq` and `curl` before anything else, and stops with exit 127 and an install hint per OS (`apt-get` / `dnf` / `brew`).
- Tests:
  - the three API tests skip with a reason when `jq` is missing;
  - a new test runs the script with an empty `PATH` and asserts the message and that no API call was made;
  - the containers now install `jq`, so the real code path runs there too.

## Not covered yet

- Hosted modes on other platforms: the Worker + Actions runner mode only runs on ubuntu; the Docker image is not yet built FROM ubi9. These are #149 items (3) / container target.
- The #150 platform guides should only document what this workflow actually ran.
