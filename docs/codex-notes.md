# Codex Notes

Durable working context for AI agent sessions (Codex, Claude Code, and others). Mandatory rules live in [AGENTS.md](../AGENTS.md); documentation ownership lives in [docs/README.md](./README.md).

## Project Habits

- `staging` is the practical hardware-testing branch.
- App packaging turns off optional usage telemetry by default while leaving useful integrations available to the owner. Prefer an explicit install choice for metadata lookups and an app's native opt-in flow for account-based sharing; do not use a blanket offline switch merely to obtain a better privacy badge.
- GitHub Issues are preferred for task state, backlog, and roadmap-like planning.
- Repo docs should hold context that still matters after an issue is closed.
- Temporary branch plans are allowed for multi-session work, but must be deleted, converted to issues, or reduced to durable decisions before merge.
- Keep operator runbooks single-source. The Hyper-V smoke commands and the cloud-install recipe live in `scripts/README.md`; do not duplicate full command runbooks here.

## MOS Hyper-V SSH For Codex

Use this when the user has run the MOS Hyper-V USB smoke and gives Codex the VM IPv4. The IP changes between resets; login details usually do not.

- Do not ask the user to upload SSH keys into the VM. The Hyper-V autoinstall enables password SSH for the Linux user.
- **The Hyper-V lab login is fixed and needs no lookup: `mos` / `admin1234`.** The lab ISO is built with the `lab` seed profile, which bakes that password in on purpose so anyone — human or agent — can SSH in without configuring anything first. It is a disposable VM on a private virtual switch; the password is not a secret and is fine to say out loud.
- Override it with `LINUX_PASSWORD` in `infrastructure/self-host/autoinstall/installer-config/selfhost-installer.env` (or `MOS_LINUX_PASSWORD`) if you want a different one; `USERNAME` defaults to `mos`. If a custom password is set there, do not print it in chat.
- Every build outside the lab — the published disk image, and any ISO from a bare `npm run installer:usb` — uses the `release` profile and contains no password at all; the machine generates its own at first boot. That is the correct behaviour for something shareable, and it means such a build is not SSH-reachable until someone reads the password off its console or Suite Manager. Never build a lab VM that way.
- First check port 22 from Windows:

```powershell
Test-NetConnection -ComputerName <vm-ip> -Port 22 | Select-Object ComputerName,RemotePort,TcpTestSucceeded
```

- If OpenSSH key auth fails, that does not mean SSH is broken. `plink.exe` from PuTTY works well for non-interactive password SSH and is commonly installed at `C:\Program Files\PuTTY\plink.exe`.
- Pin the host key before using `plink`. If needed, let OpenSSH record the host key with `StrictHostKeyChecking=accept-new`, then inspect the actual known-hosts file from `ssh -G`.
- Expected installed paths:
  - checkout: `/opt/mos/repo`
  - Suite Manager state: `/var/lib/mos/suite-manager`
  - app secrets: `/var/lib/mos/suite-manager/app-secrets`
- Expected service names:
  - `mos-suite-manager`
  - `mos-app-agent`
  - `mos-homepage`
  - `mos-homepage-agent`
  - `mos-https-agent`
- Keep live checks read-only unless the user explicitly approves a reversible tamper test. Safe tamper tests include stopping/restarting an app container or service to verify status recovery; do not delete volumes, app data, DNS secrets, or the VM unless explicitly confirmed.

## Useful Gotchas

- USB installer and managed updater paths are related but not identical. Bootstrap changes may still require a reflash until updater self-refresh of host scripts/units is proven.
- Railway-like deployments should stay notify-only; the platform applies updates.
- Self-host managed updates must keep the host-control boundary explicit.
- For Homepage external service tiles, `href` is the public/browser URL and `mos.proxy.upstream` is the private target.
- Homepage resolves a bare `icon:` name, and every `mdi-`/`si-` name, on jsDelivr in the browser. Tiles MOS writes use suite paths instead (decision of 2026-12-19); seeded config and E2E journeys must not add a bare or `mdi-` icon. Ref: https://gethomepage.dev/configs/services/#icons
- MOS should not rewrite arbitrary user-authored Homepage URLs when the domain changes. Safe regeneration belongs to MOS-managed structured tiles or explicit user-confirmed conversion.
