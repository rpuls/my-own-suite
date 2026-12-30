---
title: Host agents
description: Reference for the six root-owned My Own Suite host agents — what each does, its systemd unit and socket, and how to inspect or restart them.
---

Host agents are the privileged half of the [MOS privilege boundary](/docs/reference/architecture/): small root-owned services that perform host actions on behalf of the unprivileged Suite Manager web app. Each one is a systemd service reachable **only** over its own local Unix socket (mode `0660`, group `mos-agent` — no TCP ports, no LAN exposure), and each exposes a short list of explicit, validated operations rather than general command access.

## The agents

| Agent | Unit | What it owns |
| --- | --- | --- |
| HTTPS | `mos-https-agent` | The [Cloudflare DNS-01 flow](/docs/guides/https-domain/): verifies the token against the zone, stores it root-only, rewrites the Caddyfile atomically with checkpoint/rollback, restarts Caddy. |
| Homepage | `mos-homepage-agent` | Validates and applies allowlisted [dashboard YAML](/docs/guides/customize-homepage/) and the MOS-owned home route snippet; keeps a 10-checkpoint history; restarts/reloads only when content actually changed. |
| App runtime | `mos-app-agent` | The Docker side of [app management](/docs/guides/apps/) — the largest agent, and the one with a versioned contract. See below. |
| Backup | `mos-backup-agent` | Drive discovery and mounting, whole-suite [backup and restore](/docs/guides/backup-restore/) jobs (one at a time). |
| Update | `mos-update-agent` | [Managed updates](/docs/guides/updates/): track configuration and update jobs, each run as a transient systemd unit so an update survives the agent restarting itself. A job a restart or power cut cut off is marked so, and the agent finishes that update itself once the server is back, retrying over the next hour. It also performs the server restart an Ubuntu kernel patch needs, and refuses one while an update or a backup is running. |
| Terminal | `mos-terminal-agent` | [Terminal access](/docs/guides/ai-assistants/#let-an-assistant-run-commands-on-your-server) for one AI assistant: runs its commands as root while a grant lasts. Never enabled at boot, and the grant lives only in `/run`, so a restart ends it. |
| Lab reset | `mos-lab-reset-agent` | **Lab installs only** (USB/Hyper-V with `MOS_LAB_RESET_ENABLED=1`): clears disposable lab state for repeatable testing. Absent on normal installs. |

Sockets live at `/run/mos-<name>-agent/agent.sock`.

## The app runtime agent

The app agent is where the boundary is under the most pressure, so it's worth spelling out. It accepts bounded structured projections and host-owned snapshot identities — never repository-relative build paths — across three groups of operations:

- **Runtime** — apply, stop, remove, connect an app to another app's network, run a health check.
- **Snapshots** — copy only validated package files into the host-owned root, for a package from the catalog or from an external source.
- **Updates** — stage a candidate, build it, activate it, roll it back, promote it, and reclaim the images the outgoing package named.

Suite Manager and this agent ship in the same managed update, so they agree on one contract version or MOS refuses to install, update or remove an app at all — with both numbers named, in the message and in the diagnostics file you can export from [Suite Manager](/docs/guides/suite-manager/). There is no capability negotiation and no tolerance for a mismatched pair in either direction: an agent left behind by a half-applied update is a fault to fix, not a mode to run in. Installed apps keep running while it lasts.

It owns two storage roots. Installed [package snapshots](/docs/reference/app-packages/) live under `MOS_APP_PACKAGE_ROOT` (`/var/lib/mos/app-packages`, `root:mos-agent`, mode `2750`, so Suite Manager can read but not write them); candidate downloads land under the private `MOS_APP_CANDIDATE_ROOT` (`/var/lib/mos/suite-manager/app-candidates`), the only place an unvalidated package may ever sit.

Three behaviors matter more than the list. The agent re-verifies the expected snapshot digest before it builds anything, so a candidate that changed after you previewed it is refused rather than built. Update stages are separate operations — build the candidate, activate it, then promote or roll back — so an interruption leaves a state that can be recovered or reported rather than a half-applied app. And promotion reclaims the images its own package digest names, using `docker image rm` without `--force`, so an image a container still needs simply stays. The agent also reports its host architecture, which is how Suite Manager refuses an incompatible package before a build fails halfway. Stop preserves routes, volumes, config, secrets, and snapshots; only the explicitly destructive remove deletes them.

## How they're installed and updated

All agents (and the Suite Manager / Homepage / Caddy units) are rendered from one set of definitions. The installer writes them once on a fresh machine, and one reconciliation script, `scripts/reconcile-system.cjs`, rewrites them from the same definitions during every [managed update](/docs/guides/updates/). That's what guarantees an update refreshes the agents along with everything else: reconciliation is the single writer of repo-owned units, sockets, groups, and the pinned Caddy binary on an installed machine.

## Operating them

They are ordinary systemd services:

```sh
systemctl status mos-backup-agent     # is it running?
journalctl -u mos-backup-agent -e     # its logs
systemctl restart mos-backup-agent    # the classic fix
```

Suite Manager degrades gracefully per agent — if the Backup screen says the host backup service is unavailable, that means exactly one unit is down, and the other screens keep working. Running a managed update (or `sudo node scripts/reconcile-system.cjs` from `/opt/mos/repo`) reconverges everything.

## Design rules

Two rules keep this layer trustworthy, and they are treated as architecture, not style:

1. **Agents grow by adding explicit capabilities, never by granting Suite Manager arbitrary host access.** Each new need becomes a named, validated operation.
2. **Secrets cross the boundary minimally.** App secrets are materialized per apply-request only; the Cloudflare token goes straight to a root-only file and is never readable back through any API.
