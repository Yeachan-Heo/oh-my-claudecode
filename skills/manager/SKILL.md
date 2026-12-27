---
name: manager
description: Cross-project manager for the owner's work. Reads the plans and ledgers of several repositories for a time window, reports what was delivered, what is still owed and which decisions wait for the owner, with evidence and stated coverage gaps. Routes a correction to the session that already owns the work. Manual only, run /oh-my-claudecode:manager.
argument-hint: "[status | report [--since <date>] | route <correction>]"
disable-model-invocation: true
metadata:
  credits:
    manager-routing: loopx
    manager-reporting: loopx
---

<!-- Adapted from loopx (Apache-2.0): capabilities/manager_context/skills/loopx-manager/SKILL.md and
templates/REPORTING.md, templates/FOLLOWTHROUGH.md. Wording is rewritten for OMC; see docs/CREDITS.md. -->

# Manager

Keeps the owner's work across several repositories in view. This skill reads. It writes nothing except
the periodic report state, and only through `scripts/report.mjs --commit`. It never creates goals,
changes tasks, merges, publishes or starts workers on its own.

Read `references/reporting.md` before writing any report, and `references/followthrough.md` before routing a correction.

## Modes

Parse the argument first: `status`, `report [--since <date>]`, or `route <correction>`. No argument means `status`.

When this file was read as text (a compacted plugin install reads `skill-bodies/manager/SKILL.md`), `${CLAUDE_SKILL_DIR}` and `${CLAUDE_PLUGIN_ROOT}` are not substituted. Replace `${CLAUDE_SKILL_DIR}` in every command below with the directory that holds this `SKILL.md`; in `skill-bodies/manager/` that directory also holds `scripts/`.

### status

Portfolio of the given repositories for the default window: the previous local midnight to now.

```
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/manager" "${OMC_PLUGIN_ROOT:-}/skills/manager"; do [ -f "$H/scripts/report.mjs" ] && break; H=; done; [ -n "$H" ] || { echo "manager: scripts/report.mjs not found" >&2; exit 1; }; node "$H/scripts/report.mjs" status --root <dir> [--root <dir>]...
```

Repeat `--root` for each repository. Pass the owner's repositories only. A root that is missing, is not a directory, sits outside git and workspaces, or is a repository with no `.omc` directory yet has no state of its own: it is listed as a coverage gap (`no_omc_dir`), not as idle. A repository subdirectory reads its repository's state. Roots that resolve to one state root are read once; each further one is listed as `shares_state_root`.

### report

The same portfolio for a stated window. `--since <date>` starts at that local midnight and ends now.

```
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/manager" "${OMC_PLUGIN_ROOT:-}/skills/manager"; do [ -f "$H/scripts/report.mjs" ] && break; H=; done; [ -n "$H" ] || { echo "manager: scripts/report.mjs not found" >&2; exit 1; }; node "$H/scripts/report.mjs" status --root <dir>... --since <date>
```

Write the answer in the session's language, following `references/reporting.md`.

Periodic reports use the stored window. Run them with:

```
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/manager" "${OMC_PLUGIN_ROOT:-}/skills/manager"; do [ -f "$H/scripts/report.mjs" ] && break; H=; done; [ -n "$H" ] || { echo "manager: scripts/report.mjs not found" >&2; exit 1; }; node "$H/scripts/report.mjs" periodic --root <dir>... --cadence 1d [--state-dir <dir>] [--commit]
```

- The first run without state only records the current time; no window is reported yet. Run it with `--commit`: without it nothing is stored and every later run starts over.
- Later runs report the newest full cadence window and list missed ones as `missed_cadence`.
- `--commit` stores the reported window end as `lastEnd` with its zone in `report-state.json`, in `--state-dir` or else
  in `state/manager` under the OMC state root (the git root or the workspace of the working directory).
  Commit once per reported window. If delivery of the printed result fails, deliver that same result again;
  do not run the command a second time with `--commit`.
- A run in another zone than the stored one is refused: pass the same `--tz`. A run with another `--cadence` or another set of `--root` is refused too: pass its own `--state-dir`. Outside git and workspaces the default
  state is shared under `~/.omc`; pass `--state-dir` to keep it apart. Before the default moved to the OMC state root, the
  state was read from `.omc/state/manager` in the working directory; that file is not read now, so move it to the state
  root or pass `--state-dir` with its path.
- To schedule the periodic report, print this line with the owner's roots filled in, for the owner to run. Do not
  schedule it yourself. Each loop run is one periodic run with `--commit`:
  `/loop 1d Read the manager SKILL.md (in ${CLAUDE_SKILL_DIR}, or in ${CLAUDE_PLUGIN_ROOT}/skills/manager when that is empty) and run: periodic --root <dir>... --cadence 1d --commit`

Plan counts come from the OMC plan inventory (`omc plans list --json`). If the inventory is not installed,
the command exits with code 3 and `inventory_unavailable`. Report that as a blocker. Do not count plans by hand.

### route

Use this when the owner corrects work that another session already owns. The full procedure is in
`references/followthrough.md`. In short:

1. Name the subject, the responsible session and who may decide. Verify these before sending anything.
2. Check the current external state (open PR, CI, merged or closed) with read-only commands before asking the owner.
3. Send the correction to the owning session with the original request attached. Do not repeat a request that was already delivered.
4. Call `omc_coordinator_delegate_plan` only after the owner confirms the start: it starts a new background planning session (ralplan) in the given `cwd`; this is a real run, not a display of a plan.

With the coordinator tools (`omc_coordinator_list_sessions`, `omc_coordinator_send_prompt`,
`omc_coordinator_delegate_plan`) you may route. Without them, read files only and say which tool is missing.

## Separate owner decisions from agent work

For every report and route, list three groups and keep them apart:

- **Owner decisions**: a choice only the owner can make, with each option's effect and a recommended order.
- **Agent work**: what a responsible session can continue without the owner, and who holds it.
- **Coverage gaps**: roots, plans or ledgers that were not read, and why.

If there are no new owner decisions, say so in one line.

## Boundaries

- Read-only unless the owner gives a concrete change. A correction routed to a session is delivered, not executed here.
- Do not treat a missing read, a missing ledger line or an unreadable root as "no progress".
- Historic `open` or `waiting` records prove nothing about current need. Check the live state first.
- Keep a finished result finished: an already accepted result is reported, not redone.
- Costs are reported separately: stated budget, observed spend, and unknown parts.
- No credentials, tokens or private paths go into the output or into a message to another session.

## Output

Lead with the window and the one-line overall judgment. Then delivered items, owed results, owner decisions and
evidence, in that order. Read `references/reporting.md` for the exact layout.
