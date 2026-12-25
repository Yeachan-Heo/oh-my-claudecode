# Effort levels

Two parts. The general criteria apply to any repository. The oh-my-claudecode section applies only when the repository being estimated is oh-my-claudecode (its `package.json` name is `oh-my-claudecode`); in any other repository, skip it. Pick the highest level that any touched part reaches.

## General criteria (any repository)

### SMALL (1 day or less)

- A text change: wording, typos, log or message text, help text.
- A change to one file that does not change a public interface, a stored format or another module.
- A single-file bug with a known cause, where the stack trace or the report points at the offending line.

### MEDIUM (2 to 3 days)

- A change that spans two or more modules, packages or layers, with its tests.
- A new feature in one module, with tests and its interface documented.
- A change to a public function or endpoint, with its callers and tests updated.

### LARGE (3 days or more)

- A change to a shared contract: a public API, a stored data format, a configuration format or a migration, with consumers in several places.
- Code that runs on every request, session or process start: lifecycle, startup, persistence or concurrency code.
- Work that depends on the platform: paths, process spawning, shell quoting, file locking.

## oh-my-claudecode categories (only for the oh-my-claudecode repository)

The categories name the parts of oh-my-claudecode as they are laid out in the repository. The subsystems are described in `docs/ARCHITECTURE.md`.

### SMALL (1 day or less)

- One skill file (`skills/<name>/SKILL.md`) changed, with no other surface affected.
- One hook message changed: the text a hook script in `scripts/` prints or injects.
- One CLI flag or its help text in `src/cli/`.
- Typos, wording, and log text.
- A single-file bug with a known cause, where the stack trace or the report points at the offending line.

### MEDIUM (2 to 3 days)

- A new MCP tool: its definition in `src/tools/` and its registration in `src/mcp/`, with a test.
- A change to one hook script in `scripts/` with its test.
- A change that spans `src/` and `scripts/` together.

### LARGE (3 days or more)

- The Stop hook and the persistent-mode hook: they run at the end of every session.
- tmux and team: sessions, panes, and worker lifecycle (`src/team/`, team commands in `src/cli/`).
- Jev compaction: the `OMC_JEV_*` features.
- Windows: paths, process spawning and batch-file handling.
- Packaging the bridge: the generated `bridge/` output and its build.

## Never SMALL (any repository)

- Any bug that is intermittent, flaky, platform-specific, or only reproduces in an environment such as tmux, Windows or an IDE. Rate it MEDIUM or LARGE, by the criteria it reaches, because reproducing it costs extra time.
