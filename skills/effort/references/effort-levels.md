# Effort levels for OMC

The categories below name the parts of oh-my-claudecode as they are laid out in the repository. The subsystems are described in `docs/ARCHITECTURE.md`. Pick the highest level that any touched part reaches.

## SMALL (1 day or less)

- One skill file (`skills/<name>/SKILL.md`) changed, with no other surface affected.
- One hook message changed: the text a hook script in `scripts/` prints or injects.
- One CLI flag or its help text in `src/cli/`.
- Typos, wording, and log text.
- A single-file bug with a known cause, where the stack trace or the report points at the offending line.

## MEDIUM (2 to 3 days)

- A new MCP tool: its definition in `src/tools/` and its registration in `src/mcp/`, with a test.
- A change to one hook script in `scripts/` with its test.
- A change that spans `src/` and `scripts/` together.

## LARGE (3 days or more)

- The Stop hook and the persistent-mode hook: they run at the end of every session.
- tmux and team: sessions, panes, and worker lifecycle (`src/team/`, team commands in `src/cli/`).
- Jev compaction: the `OMC_JEV_*` features.
- Windows: paths, process spawning and batch-file handling.
- Packaging the bridge: the generated `bridge/` output and its build.

## Never SMALL

- Any bug that is intermittent, flaky, platform-specific, or only reproduces in an environment such as tmux, Windows or an IDE. Rate it MEDIUM or LARGE, by the parts it touches, because reproducing it costs extra time.
