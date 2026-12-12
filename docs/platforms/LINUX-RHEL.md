# Linux: RHEL, Rocky, AlmaLinux, CentOS Stream, Fedora

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: install, connect and keep running the server on RHEL-family Linux. All systems: [README.md](README.md).

## 1. Install

```sh
sudo dnf install -y git
dnf module list nodejs                  # releases that ship Node as module streams list them here
sudo dnf module enable -y nodejs:22     # pick a stream 20 or newer from that list
sudo dnf install -y nodejs
node --version                          # v20 or newer
```

If `dnf module list nodejs` shows nothing (Fedora and newer releases without module streams), `sudo dnf install -y
nodejs` installs the distribution's current Node directly; check the version. If nothing 20+ is offered, use the
official binaries from nodejs.org. `gh`: cli.github.com lists its dnf repository (only for `gh_run`).

Get the repository: `git clone https://github.com/<owner>/github-mcp ~/github-mcp`.

## 2. Connect a desktop client (local mode)

As on any Linux: full path from `which node` (usually `/usr/bin/node`), see
[LINUX-DEBIAN-UBUNTU.md](LINUX-DEBIAN-UBUNTU.md) and [LOCAL.md](../LOCAL.md#client-settings).

## 3. Serve other machines (HTTP mode, optional)

Start it and keep it running as in [LINUX-DEBIAN-UBUNTU.md](LINUX-DEBIAN-UBUNTU.md) (systemd unit from
[HOSTING.md](../HOSTING.md#keep-it-running)). RHEL-family extras:

- **SELinux** (enforcing by default):
  - Keep the app under `/opt/github-mcp` (or another system folder), not in a home folder: confined services may not
    read home folders.
  - nginx as the HTTPS front must be allowed to connect to the local port:
    `sudo setsebool -P httpd_can_network_connect 1`.
  - If something is blocked, `sudo ausearch -m avc -ts recent` shows why.
- **firewalld:** open only HTTPS for the proxy, never the server's own port:
  `sudo firewall-cmd --permanent --add-service=https && sudo firewall-cmd --reload`.
- **Podman** instead of Docker: the repository's `Dockerfile` builds with `podman build -t github-mcp .` and runs with
  the same options as in [HOSTING.md](../HOSTING.md#keep-it-running).

## Known quirks

- **Module stream stuck on an old version:** `sudo dnf module reset -y nodejs`, then enable a newer stream.
- **Older minor releases** may not offer a 20+ stream yet; check `dnf module list nodejs` before you start.

## Tested on

In containers on an Ubuntu 24.04 host (no real RHEL machine), weekly in `platform-e2e.yml`, with Node and git (and
`jq` when the enabled repositories have it) installed from `dnf`. Node stream 22, except RHEL 8 (stream 20) and Fedora /
CentOS Stream 10 (the distribution's default Node). Last result PASS on 2026-12-08 for: RHEL 9 (UBI 9), RHEL 8 (UBI 8),
Rocky Linux 9, AlmaLinux 9, Fedora (latest), CentOS Stream 9 and 10. Covered: the full test suite and the local-mode
end-to-end check (stdio + HTTP).

Containers **don't** cover SELinux, firewalld or systemd, so treat those notes as guidance, not tested steps.

**`jq` for the Cloudflare tunnel script.** Minimal RHEL-family images don't ship `jq`. `scripts/cf-vpc.sh` needs it
(and `curl`) and now stops with an install hint if either is missing: `sudo dnf install -y jq curl`. Local mode itself
doesn't need it. See [the platform report](../research/PLATFORM-E2E-2026-12-08.md).
