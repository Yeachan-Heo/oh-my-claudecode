---
name: healthcheck
description: Read-only host risk audit (SSH, firewall, updates, exposure, disk encryption; non-Time Machine backups are reported as a gap) with staged hardening that needs approval.
argument-hint: "[audit | harden]"
disable-model-invocation: true
---

# Host healthcheck

Goal: assess host risk with read-only checks, then propose staged hardening that cannot break access.

OMC does not manage your firewall, SSH or OS updates. This skill reports on them and proposes changes; you approve each change before it runs.

## Modes

- `audit`: run the read-only checks for the host OS and report. This is the mode when none is given.
- `harden`: propose the hardening items that fit the posture, then apply each one only after its approval.

## Rules

- Run read-only checks when requested or approved. Every change needs explicit approval.
- Do not change SSH or firewall settings until the access path works from a second session.
- Prefer reversible steps and give a rollback with each one.
- Never claim OMC manages the OS firewall, SSH or updates.
- If the role or the access path is unknown, recommend only.
- Offer choices as a numbered list.
- Never print secrets: keys, tokens, passwords or environment values.

## Context to infer first

- OS and version; container or host; privilege level.
- Access path: local, SSH, RDP or tunnel.
- Network exposure: public IP, reverse proxy, tunnel or LAN only.
- Backup status, disk encryption and automatic security updates.
- Usage mode: personal workstation, local assistant box, remote server or other.

Ask only for missing facts.

## Read-only checks

Run the checks for the host OS only when requested or approved; otherwise ask once.

- Linux: the commands are in `linux.md`, section `Check commands`.
- macOS: the commands are in `macos.md`, section `Check commands`.
- Windows: the commands are in `windows.md`, section `Check commands`.

Backup checks exist only for Time Machine (`tmutil`, in `macos.md`). For other tools, name your backup tool and its status command, or report backups as a gap. SSH values come from `sshd -T` on each OS; it may need root, and without it, report SSH as a gap.

Read-only checks exclude configuration, service and firewall changes. Run `/oh-my-claudecode:omc-doctor` for the OMC installation; it does not check the host.

OMC provider gateway: confirm it listens on 127.0.0.1 only. It has no option to change the interface (docs/PROVIDER-WORKERS.md, Local proxy section). Check the bind address with `ss -ltnp` (Linux) or `netstat -an -p tcp` (macOS).

## Risk profile

If unclear, ask which posture to use for hardening:

1. Convenience: local or private, minimal prompts.
2. Balanced: secure defaults, low friction.
3. Strict: remote, public or sensitive data; more lock-down.

## Report shape

- Current posture: one paragraph.
- Findings: severity, evidence and why it matters.
- Recommended plan: staged and reversible.
- Commands: read-only first, then changes after approval.
- Gaps: what could not be checked.

## Hardening

Propose only the items that fit the posture, from `hardening.md`, section `Hardening menu`, and from `hardening-access.md`, section `Hardening menu`. Each item names a verification and a rollback, or states that none exists. Apply one item at a time, after its approval.
