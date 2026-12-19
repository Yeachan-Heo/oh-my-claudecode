---
name: beads
description: "Persistent task memory with the bd tracker for work that spans sessions: dependencies, claims, compaction recovery, and Dolt sync. Manual entrypoint for repositories that contain .beads/."
argument-hint: "[optional task id or bd command]"
disable-model-invocation: true
metadata:
  credits:
    task-memory-guide: beads
    author: Steve Yegge
    url: "https://github.com/gastownhall/beads"
    license: MIT
    source: "plugins/beads/skills/beads/SKILL.md; .agent/workflows/resolve-beads-conflict.md"
---

# Beads: Persistent Task Memory

Graph-based issue tracker that survives conversation compaction. Use it for work that spans sessions or has blockers. `bd prime` is the source of truth for current CLI guidance.

## bd or TodoWrite

**Decision test**: "Will I need this context in 2 weeks?" YES = bd. NO = TodoWrite.

| bd (persistent) | TodoWrite (ephemeral) |
|-----------------|-----------------------|
| Multi-session work, dependencies, compaction survival | Single-session linear tasks |
| Dolt-backed sync between machines | Conversation-scoped |

## Prerequisites

- `bd --version` runs. This guide was written against bd 0.60.0. If the version is newer, run `bd prime` first, since the commands may have changed.
- The `bd` binary is on PATH.
- A git repository is expected. Without git, the tracker needs `BEADS_DIR` with `--stealth`.
- `bd init <prefix>` has run once in the project. A human runs it, not the agent.

## Commands

Run `bd prime` for AI-oriented workflow context. Run `bd <command> --help` for the exact usage of one command.

Essential commands: `bd ready`, `bd create`, `bd show`, `bd update`, `bd close`, `bd dolt push`.

## Session Protocol

1. `bd ready`: find unblocked work.
2. `bd show <id>`: read the full context.
3. `bd update <id> --claim`: claim the task and start it.
4. Add notes while you work. Notes are what survives compaction.
5. `bd close <id> --reason "..."`: complete the task.
6. `bd dolt push`: push to the Dolt remote, if one is configured.

## Recover After Compaction

1. `bd list --status in_progress --json`: list the tasks this work already holds.
2. `bd show <id> --long`: read the notes and the extended metadata.

## Discover Work Mid-Task

`bd create "Found bug" -t bug -p 1 --deps discovered-from:<current-id> --json` records the new task and links it to the current one.

## Output

Append `--json` to any command for structured output. Status icons: `○` open, `◐` in progress, `●` blocked, `✓` closed, `❄` deferred.

## Examples

Track a multi-session feature:

```bash
bd create "OAuth integration" -t epic -p 1 --json
bd create "Token storage" -t task --deps blocks:oauth-id --json
bd ready --json                    # shows unblocked work
bd update <id> --claim --json      # claim and start
bd close <id> --reason "Implemented with refresh tokens" --json
```

## Advanced Features

| Feature | CLI |
|---------|-----|
| Molecules (templates) | `bd mol --help` |
| Chemistry (pour and wisp) | `bd pour`, `bd wisp` |
| Agent beads | `bd agent --help` |
| Async gates | `bd gate --help` |
| Worktrees | `bd worktree --help` |

## Dolt Conflicts

When `bd dolt pull` reports conflicts, follow [the conflict procedure](resources/dolt-conflicts.md). Resolve one table at a time. Do not resolve every table to one side.

## Plans

To turn a Claude Code plan into an epic with one task per phase, follow [the plan conversion procedure](resources/plan-to-beads.md).

## Error Handling

| Error | Fix |
|-------|-----|
| `database not found` | `bd init <prefix>` in the project root |
| `not in a git repository` | `git init` first |
| `disk I/O error (522)` | Move `.beads/` off a cloud-synced filesystem |
| Status updates lag | Use server mode: `bd dolt start` |

## Validation

If `bd --version` reports newer than 0.60.0, this skill may be stale. Run `bd prime`. It updates with each bd release and is the canonical source of truth.
