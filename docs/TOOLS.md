# MCP Tools

> OMC provides MCP tools for state management, code intelligence, and data analysis.

The standalone MCP server exposes its tools by default, with one more when `OMC_TASK_LIST=1` is set. Groups named in `OMC_DISABLE_TOOLS` are hidden; see [Disabling Tool Groups](#disabling-tool-groups).

Unlike skills that users invoke directly, tools are used internally by agents during task execution.

## Tool Categories

- [State](#state) — Manage execution mode state
- [Notepad](#notepad) — Persistent notes that survive context compaction
- [Project Memory](#project-memory) — Long-term per-project memory across sessions
- [LSP](#lsp) — Language Server Protocol code intelligence (12 tools)
- [AST Grep](#ast-grep) — Structural AST-based code search and replacement
- [Python REPL](#python-repl) — Persistent Python execution environment
- [Session Search](#session-search) — Search previous session history
- [Trace](#trace) — Agent flow trace analysis
- [Shared Memory](#shared-memory) — Cross-agent shared memory for team coordination
- [Wiki](#wiki) — Persistent project knowledge pages
- [Memory Save and Entry](#memory-save-and-entry) — Saves, shows and changes wiki decisions (registered with `OMC_MEMORY=1`)
- [Task List](#task-list) — Subagent task list (opt-in with `OMC_TASK_LIST=1`)
- [Agent Result](#agent-result) — Saved final report of a subagent (opt-in with `OMC_AGENT_RESULT=1`)
- [CodeGraph](#codegraph) — Code graph questions through the CodeGraph CLI (opt-in with `OMC_ENABLE_TOOLS=codegraph`)
- [Semantic Index](#semantic-index) — Find code by meaning from a local or remote embedding model (opt-in with `OMC_SEMANTIC_INDEX=1`)
- [Media Memory](#media-memory) — Recalls the OCR, probe and transcript text of media files a session read (registered with `OMC_MEDIA_MEMORY=1`)
- [Desktop](#desktop) — Read a desktop window and act on its elements (opt-in with `OMC_DESKTOP=1`, Linux X11)
- [Research Ledger](#research-ledger) — Claim and evidence ledger for research runs (opt-in with `OMC_ENABLE_TOOLS=research`)
- [SSH](#ssh) — Runs commands and works on files on hosts from the ssh host registry (opt-in with `OMC_ENABLE_TOOLS=ssh` or `ssh-files`)
- [Research Notebook](#research-notebook) — Research runs with a notebook and Python execution (opt-in with `OMC_ENABLE_TOOLS=research`)
- [Wish List](#wish-list) — Notes for a person and questions the agents ask (`ask_later`), recorded with `OMC_WISHLIST=1`
- [Skills](#skills) — Internal skill management tools
- [Deepinit Manifest](#deepinit-manifest) — Incremental AGENTS.md regeneration manifest
- [Path Tools](#path-tools-opt-in) — Resolve, find, set and validate one value in a JSON, JSONC, JSONL, YAML or Markdown file (opt-in with `OMC_ENABLE_TOOLS=path`)
- [IP Lookup](#ip-lookup) — City, region and country of IP addresses from a local database (opt-in with `OMC_ENABLE_TOOLS=geoip`)
- [SQLite](#sqlite) — Read-only SQLite database access (opt-in with `OMC_ENABLE_TOOLS=sqlite`)
- [Debug](#debug) — One DAP debugger session (opt-in with `OMC_ENABLE_TOOLS=debug`)
- [Hindsight](#hindsight) — Memory server tools (opt-in, `OMC_ENABLE_TOOLS=hindsight`)
- [Archive](#archive) — Lists and reads zip, tar and tar.gz archives (opt-in with `OMC_ENABLE_TOOLS=archive`)
- [Mermaid](#mermaid) — Renders Mermaid diagrams to text (opt-in with `OMC_ENABLE_TOOLS=mermaid`)
- [Telegram](#telegram) — Sends a project file to the Telegram chat (opt-in with `OMC_ENABLE_TOOLS=telegram`)
- [GitHub](#github) — Reads GitHub issues and pull requests through the gh CLI (opt-in with `OMC_ENABLE_TOOLS=github`)
- [Document](#document) — Reads the text of docx, xlsx, pptx, odt, ods, odp, epub and rtf files (on by default; `OMC_DISABLE_TOOLS=document` turns it off)
- [Remote Tasks](#remote-tasks) — Runs a task on another OMC host through ssh (opt-in with `OMC_ENABLE_TOOLS=remote`)
- [Vision](#vision) — Describe images with the profile's vision model (opt-in with `OMC_ENABLE_TOOLS=vision`)
- [Info](#info) — Harness state report `omc_info` (opt-in with `OMC_ENABLE_TOOLS=info`)
- [Custom Tools](#custom-tools) — Tools from user files in the custom tool directories (opt-in with `OMC_ENABLE_TOOLS=custom`, standalone server only)
- [Image](#image) — Generates and edits images with a provider (opt-in with `OMC_ENABLE_TOOLS=image`)
- [Secrets](#secrets-opt-in-group-secrets) — Stored secrets kept out of the conversation (opt-in with `OMC_ENABLE_TOOLS=secrets`)
- [Test Report](#test-report) — Vitest JSON report snapshots and bounded queries (opt-in with `OMC_ENABLE_TOOLS=testreport`)
- [Web Search](#web-search) — Web search through a configured provider (opt-in with `OMC_ENABLE_TOOLS=web`)
- [Stuck Report](#stuck-report) — Agent reports that it is stuck (opt-in with `OMC_REPORT_STUCK=1`)
- [Disabling Tool Groups](#disabling-tool-groups) — Hide tool groups with `OMC_DISABLE_TOOLS`
- [X](#x) — Reads an X page through the hosted x_search tool of xAI (opt-in with `OMC_ENABLE_TOOLS=x`)
- [GitLab](#gitlab) — Reads and changes GitLab through the `glab` CLI (opt-in with `OMC_ENABLE_TOOLS=gitlab`)
- [Code Index](#code-index) — Search and structure of the project code, with prompt pointers (opt-in with `OMC_ENABLE_TOOLS=code`)
- [Media Frames](#media-frames) — `media_frame` tool, with media understanding before a turn (`OMC_MEDIA_UNDERSTANDING=1`)
- [Shared MCP servers](#shared-mcp-servers) — `omc mcp share` runs one user-scope stdio server once for all open sessions (off until you share a server)

---

## State

State tools manage the state of OMC execution modes (autopilot, ralph, team, ultragoal, and related workflows). Legacy/retired mode state such as `ultrawork` may remain only for cleanup and diagnostics; it is not invocable. Each mode records its current progress, active status, and configuration in state files.

### Storage Path

```
.omc/state/
├── sessions/{sessionId}/     # Session-scoped state
│   ├── autopilot-state.json
│   ├── ralph-state.json
│   ├── team-state.json
│   ├── ultragoal-state.json
│   └── ultrawork-state.json  # legacy/retired cleanup state; never invoke
├── autopilot-state.json      # Legacy fallback
├── ralph-state.json
├── team-state.json
├── ultragoal-state.json
└── ultrawork-state.json      # legacy/retired fallback state; never invoke
```

With a `session_id`, a tool works on the state of that session. Without one, `state_write` writes the legacy path, `state_read` reads the legacy state and the state of every session, and `state_clear` deletes them all.

### Tools

#### `state_read`

Reads the state for a given mode.

```
state_read(mode="ralph")
state_read(mode="ralph", session_id="abc123")
```

Returns an empty response if no state file exists.

#### `state_write`

Saves the state for a given mode.

A write merges into the active run of the same `session_id`: fields the call does not name are kept. When the current state is finished (not active), or the write carries no `session_id` and the state has an owner, the state is replaced and the new run starts from zero. A write with a `session_id` to state owned by another session is rejected with an error in every mode. The replace rule does not apply to `autopilot` (it always merges) or `team` (its own write path). An active write records `started_at` and, when `session_id` is given, the owning session, if they are missing. A field set to `null` is cleared to `null`; `state_clear` removes the whole state.

```
state_write(mode="ralph", state={
  active: true,
  current_phase: "execution",
  iteration: 3,
  max_iterations: 10
})
```

#### `state_clear`

Deletes the state of a given mode.

```
state_clear(mode="ralph", session_id="abc123")
```

Without `session_id` it clears the mode in the legacy file and in every session, so a run of another session loses its state too. Pass your `session_id` to keep the runs of other live sessions. That call still removes a legacy file without an owner, and state that an ended session left active. No call stops the workers of a native team.

#### `state_list_active`

Lists all currently active sessions.

```
state_list_active()
```

Returns all session IDs and their corresponding modes under `.omc/state/sessions/`.

#### `state_get_status`

Returns a status summary for a specific session.

```
state_get_status(session_id="abc123")
```

Includes the active mode name and whether dependent modes exist.

#### `state_migrate_non_git`

Copies session-owned JSON state from a legacy non-git `.omc` root into the canonical non-git state root. Source files are neither overwritten nor deleted.

```
state_migrate_non_git(session_id="abc123", workingDirectory="/path/to/project")
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_STATE_DIR` | (unset) | Centralized state directory. When set, state persists even if the worktree is deleted. |
| `OMC_STATE_MIGRATE_REFUSE_SYMLINK_ANCESTORS` | (unset) | Set to `1` to make `state_migrate_non_git` refuse a migration root reached through a symlink between the home directory and the root, for example a `$HOME/.omc` that links to another disk. Unset, only a symlinked root itself is refused, as before. |

When `OMC_STATE_DIR` is set, state is stored at `$OMC_STATE_DIR/{project-id}/`.

```bash
export OMC_STATE_DIR="$HOME/.claude/omc"
```

### Usage Patterns

**Activate a mode:**

```
state_write(mode="autopilot", state={
  active: true,
  current_phase: "expansion",
  started_at: "2024-01-15T09:00:00Z"
})
```

**Deactivate a mode:**

```
state_clear(mode="autopilot", session_id="abc123")
```

**Check active modes:**

```
state_list_active()
→ [{session_id: "abc123", mode: "ralph", active: true}]
```

---

## Notepad

Notepad is a persistent note system that survives context window compaction. In long sessions, when important information from early in the conversation is pushed out of context, the Priority Context section of Notepad is added to the context again. The other notes stay in the file (see [Compaction Behavior](#compaction-behavior)).

### Storage Path

```
.omc/notepad.md
```

### Tools

#### `notepad_read`

Reads the full contents of the notepad.

```
notepad_read()
```

#### `notepad_write_priority`

Replaces the whole Priority Context section, which is added to the context at each session start, also after a compaction. To keep what is there, read it with `notepad_read(section="priority")` and write the old and the new text together.

```
notepad_write_priority(content="This project uses TypeScript strict mode")
```

Use for architecture decisions and critical constraints. Keep the section under 500 characters.

#### `notepad_write_working`

Saves the current working context. General-purpose notes.

```
notepad_write_working(content="Currently refactoring auth module, 3/5 files done")
```

Use for progress tracking, next steps, and information discovered during work.

#### `notepad_write_manual`

Deprecated: use `memory_save`, or Claude Code auto memory when `memory_save` is not available. It still runs and is removed in the next major.

Manually saves a note at a specific location.

```
notepad_write_manual(content="Bug: sessionId undefined at session.ts:45")
```

#### `notepad_prune`

Cleans up old or unnecessary notes.

```
notepad_prune()
```

#### `notepad_stats`

Returns statistics about the notepad (entry count, size, etc.).

```
notepad_stats()
```

### Usage Patterns

**Record an important decision:**

```
notepad_write_priority(content="DB migration: PostgreSQL → MySQL is forbidden. Existing query compatibility issue.")
```

**Track work progress:**

```
notepad_write_working(content="TODO: 1. Fix auth module ✓  2. Add tests  3. Update docs")
```

**Restore context when resuming a session:**

```
notepad_read()
→ "Currently refactoring auth. src/auth/login.ts done. Next: src/auth/session.ts"
```

### Compaction Behavior

After a compaction the Priority Context section is added to the context. With the plugin and `OMC_MEMORY=1`, the Working Memory notes that the same session wrote are added too, as far as they fit. Read everything else with `notepad_read`.

---

## Project Memory

Project Memory manages long-term per-project memory. It persists project structure, rules, learned knowledge, and directives across sessions, enabling agents to quickly understand project context.

### Storage Path

```
.omc/project-memory.json
```

### Tools

#### `project_memory_read`

Reads the full contents of project memory.

```
project_memory_read()
```

Returns all stored notes and directives for the project.

#### `project_memory_write`

Overwrites project memory entirely.

```
project_memory_write(content={
  notes: ["Uses TypeScript strict mode", "Tests use vitest"],
  directives: ["JSDoc required on all functions"]
})
```

> **Warning:** This completely replaces existing content. For partial updates, use `project_memory_add_directive` instead.

#### `project_memory_add_directive`

Adds a directive that agents must follow.

```
project_memory_add_directive(directive="Use structured logging instead of console.log")
```

Use for coding rules, prohibitions, and requirements.

A directive can expire. Pass `ttl` (a whole number and `s`, `m`, `h` or `d`, for example `"2h"`) or an absolute `expiresAt` in epoch milliseconds, not both. An invalid `ttl` returns `invalid ttl`.

```
project_memory_add_directive(directive="Freeze src/legacy/", ttl="2h")
```

#### `project_memory_remove_directive`

Removes one directive by the id shown in `project_memory_read` with `section: "directives"`. That section lists every directive with its `id` and an `active` flag, including expired ones.

Opt-in: the tool is registered only when `OMC_ENABLE_TOOLS` names the `memory-directives` group (see [Enabling Tool Groups](#enabling-tool-groups)). Without it, remove a directive with `omc memory directives remove <id>`.

```
project_memory_remove_directive(id="dir-1a2b3c4d")
```

### Notes vs Directives

| | Notes (added by automatic learning; no manual tool) | Directives |
|---|---|---|
| Nature | Information, observations, learned knowledge | Rules, constraints, requirements |
| Example | "This project uses a monorepo structure" | "No PRs without tests" |
| Agent behavior | Used as reference for decisions | Must be strictly followed |

### Notepad vs Project Memory

| | Notepad | Project Memory |
|---|---|---|
| Scope | Current session | Entire project (persists across sessions) |
| Purpose | In-progress notes | Project rules, structure, learned knowledge |
| File | `.omc/notepad.md` | `.omc/project-memory.json` |
| Compaction | Priority Context is added to the context again | Always available |

### Usage Patterns

**Register project rules:**

```
project_memory_add_directive("This repo uses conventional commits")
project_memory_add_directive("Files under src/generated/ must not be edited manually")
```

**Expire a rule:**

```
project_memory_add_directive("Freeze src/legacy/", ttl="2h")
```

Codebase structure and learned knowledge belong in CLAUDE.md or Claude Code auto memory, not in project memory.

---

## LSP

LSP tools provide Language Server Protocol-based code intelligence: type information, go-to-definition, find references, error diagnostics, symbol search, and renaming.

A language server must be installed (e.g., `typescript-language-server`, `ty`, `rust-analyzer`, `gopls`). Use `lsp_servers()` to check installation status.

### Tools

#### `lsp_hover`

Returns type information and documentation at the specified position.

```
lsp_hover(file="src/auth.ts", line=42, character=10)
```

#### `lsp_goto_definition`

Navigates to the definition of a symbol.

```
lsp_goto_definition(file="src/auth.ts", line=42, character=10)
```

#### `lsp_find_references`

Finds all usage locations of a symbol.

```
lsp_find_references(file="src/auth.ts", line=42, character=10)
```

#### `lsp_document_symbols`

Returns the structural outline of a file (functions, classes, interfaces, etc.).

```
lsp_document_symbols(file="src/auth.ts")
```

#### `lsp_workspace_symbols`

Searches for symbols across the entire workspace.

```
lsp_workspace_symbols(query="UserConfig")
```

#### `lsp_diagnostics`

Returns errors, warnings, and hints for a file.

```
lsp_diagnostics(file="src/auth.ts")
```

Useful for immediately checking type errors after a code change.

#### `lsp_diagnostics_directory`

Returns diagnostics for an entire directory or project.

```
lsp_diagnostics_directory(path="src/")
```

Use after complex multi-file changes to check project-wide type errors.

#### `lsp_prepare_rename`

Checks whether a rename operation at the given position is valid.

```
lsp_prepare_rename(file="src/auth.ts", line=42, character=10)
```

#### `lsp_rename`

Renames a symbol across the entire project.

```
lsp_rename(file="src/auth.ts", line=42, character=10, newName="AuthService")
```

#### `lsp_code_actions`

Returns available refactoring actions for a range.

```
lsp_code_actions(file="src/auth.ts", startLine=40, endLine=50)
```

#### `lsp_code_action_resolve`

Returns detailed information for a specific code action.

```
lsp_code_action_resolve(action=<action_object>)
```

#### `lsp_servers`

Returns the list of available language servers and their installation status.

```
lsp_servers()
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_LSP_TIMEOUT_MS` | `15000` | LSP timeout in positive whole milliseconds (maximum `2147483647`; invalid or out-of-range values use the default). Increase for large repos or slow servers. |
| `OMC_LSP_TOOLS` | on (unset) | SDK sessions only. Sets `features.lspTools` for `createOmcSession()`, which pre-approves the LSP tools: `true` turns them on; `false` and any other value turn them off. Unset, `features.lspTools` in `omc.jsonc` decides, and the tools are on unless it is `false`. |
| `OMC_LSP_DAEMON` | unset (off) | Set to `1` to share one LSP daemon per user across sessions, so each language server starts once. The daemon stops 30 minutes after the last session detaches. Sessions with different `OMC_LSP_*`, `OMC_PYTHON_LSP` or `OMC_DEVCONTAINER*` settings, or a different executable search path (`PATH`/`PATHEXT`), use separate daemons. If it cannot be reached, the local tools answer and one line is written to stderr; a call whose connection is lost after dispatch is not retried locally. `node bridge/lsp-daemon.cjs --status` reports its state. Each call carries its session's `OMC_GROUPED_OUTPUT` setting and working directory, and the daemon formats that call's output with them; open documents are refreshed from disk when the file changed, and diagnostics published for a superseded document version are ignored. `lsp_diagnostics` and `lsp_replace_symbol` get budgets covering server startup, document opening and their full diagnostics wait; `lsp_diagnostics_directory` gets its own 30-minute whole-scan timeout. |

### Troubleshooting

| Problem | Solution |
|---------|----------|
| LSP tools not working | Install the language server: `npm install -g typescript-language-server` |
| Timeout errors | Increase `OMC_LSP_TIMEOUT_MS` |
| Check server status | Run `lsp_servers()` to verify installation |

---

## AST Grep

AST Grep tools use [@ast-grep/napi](https://ast-grep.github.io/) to search and replace structural code patterns. Because it operates on AST (Abstract Syntax Tree) rather than regex, it matches code structure precisely.

### Tools

#### `ast_grep_search`

Searches code using AST patterns.

```
ast_grep_search(
  pattern="console.log($$$ARGS)",
  lang="typescript"
)
```

**Meta variables:**

| Meta Variable | Description | Example |
|---|---|---|
| `$VAR` | Matches a single AST node | `$VAR.map($FUNC)` |
| `$$$` | Matches multiple AST nodes | `console.log($$$ARGS)` |

**Examples:**

```
# Find all console.log calls
ast_grep_search(pattern="console.log($$$)", lang="typescript")

# Find specific fetch call patterns
ast_grep_search(pattern="fetch($URL, { method: 'POST', $$$REST })", lang="typescript")

# Find React useState usage
ast_grep_search(pattern="const [$STATE, $SETTER] = useState($INIT)", lang="tsx")

# Find try-catch blocks
ast_grep_search(pattern="try { $$$ } catch($ERR) { $$$ }", lang="typescript")
```

A directory search has a 20-second time budget. The walk that lists the files takes at most half of it, so a listing that is cut short still leaves time to search the files it found. When the budget is reached, the output says `... (time limit reached; results may be incomplete)` and tells you to narrow `path`, so a `No matches found` line is not mistaken for a complete search. A result cut by `maxResults` says `Showing the first N match(es) (result limit reached; ...)`.

#### `ast_grep_replace`

Replaces code using structural AST patterns.

```
ast_grep_replace(
  pattern="console.log($$$ARGS)",
  replacement="logger.info($$$ARGS)",
  lang="typescript",
  dryRun=true
)
```

> **Always run with `dryRun=true` first to review changes before applying.**

The same 20-second time budget applies to the directory walk and the file scan. When it is reached, the output names the number of files searched and says that results may be incomplete. An apply (`dryRun=false`) stopped by the budget says `PARTIALLY APPLIED` in its header when the run found at least one match. Its notes then say how many files it left unchanged, or that their number is unknown when the listing was cut short. A run that found no match says `No matches found` with the same budget note.

When applying (`dryRun=false`), a file that cannot be written safely is reported as `Failed to write <file>: <reason>` and is not counted as replaced. Files are refused when they are not writable, or when they have other hard links (the write would split them). The new content is written to a new file that replaces the old one, so file watchers see a rename rather than a change, and the file keeps its mode and owner. On Windows, when the rename is refused because another process holds the file open, the content is written into the existing file instead and the file is listed as `Written in place (rename refused)`.

Files that are not searched are listed as `Skipped <file>: <reason>` and are not counted in `Searched`. At most 20 of them are listed this way; the files after them are counted in one line, `... and <N> more skipped files: <count> <reason>, ...`, grouped by reason. A file that git ignores is skipped (`ignored by git`). So is a file in a nested checkout below the searched directory (`inside a nested checkout`: a submodule or another worktree with its own `.git`), when that directory is inside git; a directory outside git is searched as a workspace, so the repositories below it are rewritten. A file named as the path is always searched. A file that is not valid UTF-8 is never written: when the pattern matches it, it is listed as `Left unchanged`. If `git check-ignore` fails, the call returns an error and writes nothing.

**Examples:**

```
# Replace console.log with logger.info
ast_grep_replace(
  pattern="console.log($$$ARGS)",
  replacement="logger.info($$$ARGS)",
  lang="typescript",
  dryRun=true
)

# Convert synchronous functions to async
ast_grep_replace(
  pattern="function $NAME($$$PARAMS) { $$$BODY }",
  replacement="async function $NAME($$$PARAMS) { $$$BODY }",
  lang="typescript",
  dryRun=true
)
```

### AST Grep vs Regex

| | Regex (Grep) | AST Grep |
|---|---|---|
| Matches against | Text patterns | Code structure |
| Whitespace/newlines | Sensitive | Irrelevant |
| Comments | Matched | Skipped |
| Refactoring safety | Risky | Structure-preserving |
| Use case | Text search | Code transformation |

### Supported Languages

TypeScript, JavaScript, TSX, JSX, Python, Go, Rust, Java, C, C++, C#, Ruby, Swift, Kotlin, and most major programming languages.

---

## Python REPL

Python REPL is a sandboxed Python execution environment where state persists across calls within a session. Used for in-memory data analysis, statistical computation, and prototyping.

### Tool

#### `python_repl`

Executes Python code and returns the result. Execution is sandboxed: imports, file I/O, and dynamic code execution are blocked, so code must be self-contained using built-in functions and persistent variables.

```
python_repl(code="data = [3, 1, 2]; print(sorted(data))")
```

### Features

**Persistent state:** Variables and functions defined in one call remain available in subsequent calls.

```python
# First call
python_repl(code="data = [3, 1, 4, 1, 5, 9, 2, 6]")

# Second call (data is still available)
python_repl(code="print(sum(data) / len(data))")
```

**Computation and transformation:**

```python
python_repl(code="""
# Token cost estimation
input_tokens = 150000
output_tokens = 50000
cost = (input_tokens * 0.003 + output_tokens * 0.015) / 1000
print(f"Estimated cost: ${cost:.4f}")
""")
```

**In-memory analysis:**

```python
python_repl(code="""
prices = [102.5, 98.3, 101.2, 99.8, 103.1]
print(f"Mean: {sum(prices) / len(prices):.2f}")
print(f"Max: {max(prices)}")
print(f"Min: {min(prices)}")
""")
```

### Use Cases

| Use Case | Description |
|----------|-------------|
| In-memory data analysis | Compute statistics on data constructed in code |
| Prototyping | Validate algorithms, test logic |
| Computation | Math calculations, cost estimation |

### Integration with scientist Agent

The `scientist` agent uses `python_repl` for data analysis tasks.

---

## Session Search

Search previous local session history and transcript artifacts.

### Tool

#### `session_search`

Searches session history and returns matching excerpts.

```
session_search(query="authentication refactor")
```

Returns session IDs, timestamps, source paths, and matching excerpts as structured JSON, wrapped as untrusted data. Excerpts are masked for known credential shapes before they are cut; sessions switched off-record are left out, and `excludeSessionId` leaves out one session and its subagents; without it, the reply carries a `note` saying the current session was not excluded.

With the default `project` (the current project), `OMC_MEMORY=1` also searches the archived transcripts of the project and its observer summaries. An extract is shown only while autonomous memory is on for the project, and its excerpt starts with `Automatically generated extract:`. An archived transcript whose session also has a live transcript is searched once, from the live file. Without `OMC_MEMORY=1` the archives and the summaries are not searched.

### Related CLI: `omc session friction report`

Use `omc session friction report --since 24h` for a local-only context-bloat and operator-friction report. The report summarizes metadata from local transcript/session/replay artifacts with counts, sizes, timestamps, and signal codes, and avoids raw prompt/session content by default. Use `--json` for local dashboards or audit scripts.

---

## Trace

Analyze agent flow trace data for debugging and performance analysis.

### Tools

#### `trace_timeline`

Displays keywords, skills, agents, and modes in chronological order.

With `OMC_TRACE_EVENTS=1` the timeline also shows the session's tool calls (with their durations where the host reports them) and its hook runs. Set the variable before the session starts; a session started without it has no hook runs or tool calls in its trace. Hook runs are filtered: `filter: "all"` (the default) shows only the hook runs that failed (an exit code other than 0 or 2) or took at least 1000 ms; `filter: "hooks"` shows every hook run, the newest 200 unless `last` is set. When `filter: "hooks"` finds no hook events, the output says none were recorded in this session and names `OMC_TRACE_EVENTS=1`. Tool errors are a separate switch (`OMC_TOOL_ERROR_TRACE=1`, see the Hooks section above).

An empty session, or no trace session at all, gets a message that names the switch: agent and skill events are recorded automatically, hook and tool events need `OMC_TRACE_EVENTS=1`. For details of the current session, use Claude Code's `/debug`.

```
trace_timeline()
```

#### `trace_summary`

Aggregates keyword frequency, skill activations, mode transitions, and, with `OMC_TRACE_EVENTS=1`, hook statistics and tool bottlenecks.

With `OMC_TRACE_EVENTS=1` the Hooks section has a table with one row per hook: runs, average and maximum time in ms, and failed runs. The Tool Performance section needs the same variable, set before the session starts. An empty session gets the same switch note as `trace_timeline`; for the current session's details, use Claude Code's `/debug`.

```
trace_summary()
```

---

## Shared Memory

Cross-agent shared memory for team coordination. Enables agents to share data across team boundaries during coordinated workflows.

The tools are registered only when `agents.sharedMemory.enabled` is not `false` in the OMC config file (`$CLAUDE_CONFIG_DIR/.omc-config.json`, or `~/.claude/.omc-config.json` when unset). The default is `true`. The setting is read when the MCP server starts.

Under `OMC_MEMORY=1`, an off-record session cannot use `shared_memory_write`, `shared_memory_delete` or `shared_memory_cleanup`; `shared_memory_read` and `shared_memory_list` still work.

### Tools

#### `shared_memory_write`

Writes a value to shared memory.

```
shared_memory_write(key="auth-spec", value="JWT with refresh tokens")
```

#### `shared_memory_read`

Reads a value from shared memory.

```
shared_memory_read(key="auth-spec")
```

#### `shared_memory_list`

Lists all keys in shared memory.

```
shared_memory_list()
```

#### `shared_memory_delete`

Deletes a key from shared memory.

```
shared_memory_delete(key="auth-spec")
```

#### `shared_memory_cleanup`

Removes all entries from shared memory.

```
shared_memory_cleanup()
```

---

## Wiki

Persistent project knowledge pages, stored in the project's `.omc/wiki/` directory. Where this section says `OMC_WIKI_HISTORY=1`, `OMC_MEMORY=1` turns that switch on too, unless `OMC_WIKI_HISTORY` is set (see [Memory switches](#memory-switches)).

### Tools

#### `wiki_ingest`

Processes knowledge into wiki pages. Creates a new page or merges into an existing one (append strategy, never replaces). One ingest can update several pages through cross-references. A `file:<path>` source (path from the project root, e.g. `file:src/a.ts`) is hashed; each later read of the page adds a `**Check:**` line when that file changed or is gone. The result lists the file sources it could not hash, the sources taken off by `removeSources` (the only way a source leaves a page), and the kept file sources whose file is not found.

```
wiki_ingest(title="auth-architecture", content="JWT with refresh tokens", tags=["auth"], category="architecture")
```

#### `wiki_query`

Searches all wiki pages by keywords and tags. Returns matching pages with snippets; it does not synthesize answers and uses no vector embeddings.

```
wiki_query(query="refresh tokens", limit=10)
```

#### `wiki_lint`

Runs health checks: orphan pages, stale content, broken cross-references, oversized pages, and structural contradictions.

```
wiki_lint()
```

#### `wiki_add`

Adds a single wiki page directly. Simpler than `wiki_ingest`; it does not merge.

```
wiki_add(title="deploy-checklist", content="1. Run migrations", category="reference")
```

#### `wiki_list`

Lists all wiki pages with their summaries, from the auto-maintained index.

```
wiki_list()
```

#### `wiki_read`

Reads one wiki page by filename, with or without the `.md` extension. With wiki history on (`OMC_WIKI_HISTORY=1`, or `OMC_MEMORY=1` while `OMC_WIKI_HISTORY` is unset), a superseded page says so and names its successor, and a withdrawn page gives its state without its text.

```
wiki_read(page="auth-architecture")
```

#### `wiki_delete`

Deletes one wiki page by filename.

```
wiki_delete(page="deploy-checklist")
```

### Graph mode (`OMC_WIKI_GRAPH=1`)

Set `OMC_WIKI_GRAPH=1` when the MCP server starts to enable typed relations between wiki pages. The graph works only for a wiki whose `.omc/wiki/SCHEMA.md` has a `## Relations` section: a table with `Relation`, `From (tag)`, `To (tag)` and `Notes` columns. Relation names are uppercase; `RELATED_TO` is rejected.

`wiki_ingest` then takes a `relations` argument. Each relation needs a `rel` from the table, a `to` page, and an `evidence` quote that appears in the content. A relation that fails a check is not stored, and the page is saved without it. Without the switch the tool has no `relations` argument, and an extra argument is dropped without a notice. With the switch on and no Relations section in the schema, relations are ignored and the result says `graph mode off`.

```
wiki_ingest(title="Alice", content="Alice wrote the billing retry logic.", tags=["person"], category="reference", sources=["session-12"], relations=[{"rel": "CONTRIBUTED_TO", "to": "billing", "evidence": "Alice wrote the billing retry logic"}])
```

#### `wiki_graph`

Queries the relations. `op` is `neighbors`, `backlinks` (relations and `[[links]]`), `traverse` (`hops` 1 or 2), `path` (up to 2 hops), `timeline` (relations by `since`), `communities` (connected components over relations), or `export` (`format` json, graphml or jsonld). The graph is built from the live pages on each call. A relation from or to a withdrawn or superseded page is left out. A relation whose evidence is gone from its page is hidden unless `includeStale=true`. Results are cut at 4 KB, at a line break, except `export`: `export` writes the whole graph to `.omc/wiki/graph.<format>` (overwriting the previous one) and returns the path and the size.

```
wiki_graph(op="traverse", from="alice", hops=2)
```

#### `wiki_relation_audit`

Without `verdicts`, returns a deterministic sample of up to 50 relations with their evidence quotes. Call again with one `{id, correct}` per sampled id; the precision goes to `log.md`, and anything below 90% is marked `below target`.

#### `wiki_merge`

`op="propose"` lists duplicate candidates with their evidence and a confidence; it changes nothing. `op="apply"` refuses unless the pairs are listed in `approved` and wiki history is on (`OMC_WIKI_HISTORY=1`, or `OMC_MEMORY=1` while `OMC_WIKI_HISTORY` is unset). With wiki history on each approved pair is merged with the same merge as `wiki_lifecycle`: the first page of the pair stays and the second is archived.

### Memory index (`OMC_MEMORY_INDEX=1`)

Set `OMC_MEMORY_INDEX=1` when the MCP server starts to answer `wiki_query` from a full-text index instead of the keyword scan. The index is a derived SQLite file at `.omc/state/index/memory.db`; it is rebuilt when the wiki, the project memory or the notepad change, and deleting it is safe. Without the switch, `wiki_query` behaves as before.

With the switch on, these changes apply to the tools:

| Tool | Change |
| --- | --- |
| `wiki_query` | `mode` takes `any` (default), `all` or `phrase`. Each hit has an `Id` line (`wiki:<slug>` or `global:<slug>`) that `wiki_read` takes as `id`, and a `Preview` of at most 500 characters, a `Truncated` flag with the `Full length`, and a `Citation` with `path`, `line_start`, `line_end`, `offset`, a snippet of at most 480 characters, and the file's `sha256`. For a `note:` or `directive:` hit, `line_start` and `line_end` are the lines of its entry in the project memory file, and `sha256` is that file's hash. |
| `wiki_read` | Takes `id` as well as `page`: `wiki:<slug>`, `global:<slug>`, `note:<timestamp>`, `directive:<timestamp>` or `notepad:main`. |
| `wiki_lookup` | `name` finds one page by exact slug, title or alias, ignoring case. An active page answers before an inactive one. A miss or several matches are reported. |
| `wiki_add`, `wiki_ingest` | Take `aliases`, which `wiki_lookup` also matches. Aliases are trimmed, and blanks and repeats (ignoring case) are dropped. |

Ranking combines BM25 with freshness (halves every 90 days), an origin weight (stated 1.0, unknown 0.8, inferred 0.7, imported 0.6, tool 0.5), and MMR diversity (lambda 0.7, Jaccard over tokens). `OMC_MEMORY_WEIGHT_<ORIGIN>` (`STATED`, `UNKNOWN`, `INFERRED`, `IMPORTED`, `TOOL`) overrides a weight, and `OMC_MEMORY_MMR=0` turns MMR off. A page's origin is its `origin` field, where `owner` and `team` count as `stated`, `agent` as `inferred` and `imported` as `imported`; without one, a page tagged `imported` has origin `imported`, a page tagged `auto-captured` has origin `unknown`, and any other page has origin `stated`. The results of other consented projects take the same order and report their origin as `owner`, `agent`, `imported` or `team`: a page tagged `auto-captured` is `agent` there.

Scope comes from `OMC_MEMORY_SCOPE`: `project` (default), `global` (the shared library only) or `project-tagged` (the project plus the library). The library is read-only: `$OMC_HOME/global-memory/wiki`, or `~/.omc/global-memory/wiki` when `OMC_HOME` is not set.

Vectors are optional. Set `OMC_EMBED_URL` (an `https` URL, or `http` on `127.0.0.1` or `[::1]` only), `OMC_EMBED_MODEL`, and `OMC_EMBED_KEY_ENV` (the name of the variable that holds the API key; the key is sent as a bearer token and never printed). The client calls `POST {url}/embeddings` in the OpenAI format; vector and keyword rankings are fused by reciprocal rank. A changed model or dimension pauses vector search (the result says `vector_paused: true`) until `omc memory index --force`. Each text is cut to 6000 characters before it is sent. If the endpoint fails, results come from the keyword index, with one warning per process, and the endpoint is not called again for 5 minutes. A text the endpoint refuses with HTTP 400, 413 or 422 is left out of the vectors for that model and is not sent again; the other texts are still filled. Vectors still missing on an open (after a failed or skipped fill, or after `OMC_EMBED_URL` was set on an existing index) are filled by the next query or `omc memory index`. Under `security.disableExternalLLM` a URL that is not `127.0.0.1` or `[::1]` is not used: memory search then works from words only, and `localhost` counts as remote.

If `better-sqlite3` or FTS5 is not available, the index is skipped with one warning and `wiki_query` uses the keyword scan. `omc memory index` exits with 1 and points to `omc memory diagnose`, which says which part is missing. A file that is not a readable database is rebuilt on the next search.

#### `wiki_lookup`

Finds one wiki page by its exact slug, title or alias, without regard to case. An active page answers before an inactive one. When several pages match, the call lists their filenames and returns no page; when none matches, it says so. It reads the pages directly and does not use the search index. Registered with `OMC_MEMORY_INDEX=1`.

Arguments: `name` (exact slug, title or alias, up to 200 characters), `workingDirectory` (optional).

```
wiki_lookup(name="auth-architecture")
```

### Write guard (`OMC_MEMORY_GUARD=1`)

Set `OMC_MEMORY_GUARD=1` when the MCP server starts. Every memory write (`wiki_ingest`, `wiki_add`, `project_memory_write`, `project_memory_add_directive`, and the three `notepad_write_*` tools that write a section) is judged against the stored items of the same tags or category: `duplicate`, `refines`, `merge` (same wiki title), `conflict`, or `clear`. The judge is lexical: it calls no model, so paraphrases with no shared words are not found. The result ends with a `Memory guard:` line for any verdict other than `clear`.

`OMC_MEMORY_CONFLICT_POLICY` decides what a conflict does. `manual_review` (default) keeps both writes and sets `conflicted: true` and `conflict_with` on both sides. `newest_wins` keeps the new write and replaces the older side: a wiki page is superseded (it needs `OMC_WIKI_HISTORY=1`), a note or directive is removed. `append_only` and `auto_reinforce` keep both writes with no flags. Notepad sections cannot carry flags, so a notepad write only reports its verdict. An unknown value is an error.

With the guard on, `memory_conflicts {action: list}` lists the open conflicts, and `memory_conflicts {action: resolve, id, other?, resolution}` settles one: `confirm` keeps `id` and replaces the other side, `contract` withdraws `id`, `revise` rewrites `id` with `content` (a wiki page also needs a `title`), and `allow` keeps both for these exact texts (`.omc/memory/conflict-allowlist.json` holds their sha256). `other` may be left out when `id` has one open conflict. The session start summary shows the open count. Resolving a wiki page needs `OMC_WIKI_HISTORY=1`.

With the guard on, `memory_blacklist {action: add, pattern, kind: substring|regex, sweep?}` refuses every later memory write (notes, directives, wiki pages, the project memory as a whole, a `memory_conflicts` revise) and restore whose text contains the pattern; the `<remember>` tags that the output hooks store and the automatic project learning are not checked (case-insensitive for a substring; a regex is at most 256 characters and must pass safe-regex). The refusal names the entry as `BLACKLISTED:<id>`. `sweep: true` also deletes the stored pages, notes and directives that match. `scope` picks the list: `project` (the default) is the project's list (`.omc/memory/blacklist.json`), and `scope: global` is the global library's own list (`global-memory/blacklist.json` beside the library wiki), which library writes are checked against. With `scope: global`, `sweep: true` deletes only the matching library pages, and the project's notes, directives and pages stay. `list` shows the entries of the chosen list; `remove {id}` deletes one from it. A refusal from the library list names that file and the way out: `memory_blacklist` remove with `scope: global`.

The native memory check runs inside the PreToolUse hook `scripts/pre-tool-enforcer.mjs` on Write, Edit and MultiEdit (its logic is in `scripts/memory-write-guard.mjs`) and judges the same way the native memory files that Claude Code writes itself: only `<config dir>/projects/<project>/memory/<name>.md`, at exactly that depth (the config dir is `CLAUDE_CONFIG_DIR`, else `~/.claude`). A text that matches a blacklist entry is denied with `BLACKLISTED:<id>`; a text that conflicts with a stored wiki page asks for confirmation. `OMC_MEMORY_GUARD=1` must be set in the environment of the hook process; the `OMC_MEMORY_CONFLICT_POLICY` setting does not apply to this hook. The hook loads the built modules under `dist/`, so it needs a build; without them only the blacklist is checked, and a message goes to stderr. A blacklist or allowlist file that is not a JSON array makes the hook ask instead of allowing. The check runs for every Write, Edit and MultiEdit and returns at once while the switch is off; with the switch on it starts git once per write to find the project root.

### Memory utility (`OMC_MEMORY_UTILITY=1`)

Set `OMC_MEMORY_UTILITY=1` when the MCP server starts and the hooks run with it too. Each recorded observation is one row in `.omc/memory/utility/observations.jsonl` (ids, label and evidence tier only). `omc memory utility` and the ranking reduce those rows on every read; `.omc/memory/utility/projection.json` is a copy of that reduction, rewritten after every row for reading by hand, and nothing reads it back. `memory_feedback {id, verdict: helpful|harmful|outdated, note?}` records the owner's verdict on one item (`wiki:<slug>`, `note:<timestamp>`, `directive:<timestamp>`, `claim:<id>`); `outdated` counts as harmful, the latest owner verdict on an item decides, and `note` is not stored. The tool carries `anthropic/requiresUserInteraction`, so the host asks the owner to confirm every call. An owner correction written from the prompt needs `OMC_MEMORY_RECALL=on` (`shadow` records no correction; see `docs/HOOKS.md`).

With the switch on, `wiki_query` (with `OMC_MEMORY_INDEX=1`) multiplies each page's score by `clamp(1 + 0.5 x utility x confidence, 0.5, 1.5)`. Only the item's own evidence counts; set observations never change an item. An item whose utility is -0.5 or lower with confidence 0.6 or more is attenuated: automatic recall leaves it out, `wiki_lint` reports it as `low-utility`, and nothing is deleted. `omc memory utility [--json]` lists the conclusions.

### History (`OMC_WIKI_HISTORY=1`)

Wiki history is on when the MCP server starts with `OMC_WIKI_HISTORY=1`, or with `OMC_MEMORY=1` while `OMC_WIKI_HISTORY` is unset. A write that replaces a page keeps the replaced bytes in `.omc/wiki/.history/<slug>/<revision>.md`, with a row in `index.jsonl`, and the page carries a `revision` number. At most 50 stored versions are kept per page; older ones fold into one range that reads report as `retention_window`. Without wiki history on, pages are written as before and no history is kept.

With the switch on:

- `wiki_read`, `wiki_query` and `wiki_list` take `knownAsOf` (the version recorded at or before that instant) and `asOf` (checks that the selected version holds at that world time, by its `valid_from` and `valid_until`; `asOf` does not choose a version). Nothing sets `valid_from` or `valid_until` on its own: `correct` carries them over from the page it replaces, and otherwise they are written by hand. `wiki_read` also takes `revision`. A read states a `verdict` (`value`, `no_recorded_assertion`, `withdrawn`, `ended` or `not_retained`) and a coverage line that names any gap (`before_retained_history` or `retention_window`). A page whose text at that time was folded out of the history (beyond the 50 retained versions) gives `not_retained`. `wiki_query` and `wiki_list` do not search or list such pages and name them in a line under the result. These reads do not use the memory index.
- `wiki_query` and `wiki_list` leave out superseded and withdrawn pages unless `includeInactive` is true. `index.md` lists active pages only.
- `wiki_delete` removes a page together with its history, except the versions that a merge archived under the same name: those stay, up to and including the last archive row.
- `omc memory history <slug> [--as-of <time>] [--known-as-of <time>]` prints the versions, or with a time the verdict, the coverage and the text of the version it selects. `--known-as-of` selects the version recorded at or before that instant; `--as-of` checks that version's `valid_from` and `valid_until`, or the current version's when `--known-as-of` is left out.
- `lintWiki` reports `superseded-link` (a link to a superseded page, with its replacement) and `validity-expired` (an active page whose `valid_until` has passed).

#### `wiki_history`

Lists the stored versions of a page, newest first: revision, when it was recorded and when the next write replaced it, the operation and request id of that write, and the sha256. Registered with `OMC_WIKI_HISTORY=1`, or with `OMC_MEMORY=1` when `OMC_WIKI_HISTORY` is not set.

Arguments: `page` (filename or slug, with or without `.md`), `workingDirectory` (optional).

```
wiki_history(page="auth-architecture")
```

#### `wiki_lifecycle`

Changes a page without losing its history. `correct` replaces a page with a new one (`title`, `content`) and marks the old one superseded. `withdraw` stops serving a page. `supersede` makes one page replace up to 25 others. `merge` moves the page named by `other` to `.omc/wiki/archive/` and points its links at `page`. `undo` reverts the request named by `target`: a page the request created is removed and its history kept; a page it changed gets its earlier content back as a new version with a higher `revision`, and the version it replaced stays in the history. `expectedRevision` must match the page revision, or nothing is written. A repeated `requestId` of the same request returns the stored receipt from `.omc/wiki/.receipts/`; another request under that `requestId` is refused. Registered with `OMC_WIKI_HISTORY=1`, or with `OMC_MEMORY=1` when `OMC_WIKI_HISTORY` is not set.

Arguments: `action` (`correct`, `withdraw`, `supersede`, `merge` or `undo`); `requestId` (unique per request: 1 to 128 letters, digits, dots, dashes or underscores); `reason` (why the change is made, up to 500 characters, kept in the receipt and the log); `page` and `expectedRevision` (every action but `undo`); `title`, `content`, `tags` and `category` (`correct`: the `title` must give another file name than the page it replaces; tags and category default to the old page's); `replaces` (`supersede`, 1 to 25 pages); `other` (`merge`); `target` (`undo`: the `requestId` of the operation to revert); `workingDirectory` (optional: the project whose wiki is changed, default the working directory).

```
wiki_lifecycle(action="withdraw", page="deploy-checklist", expectedRevision=2, requestId="withdraw-deploy-checklist-1", reason="Replaced by the runbook")
```

---

### Claims (`OMC_WIKI_CLAIMS=1`)

Set `OMC_WIKI_CLAIMS=1` when the MCP server starts. A claim is a statement about a wiki page that rests on evidence. Each claim is a file under `.omc/wiki/claims/`, and each evidence descriptor is a file under `.omc/wiki/evidence/`. Claims are not pages and are not listed as pages.

With the switch on:

- `wiki_evidence` attaches a file (its sha256 is stored, and the file is copied when it is 1 MiB or less) or a reference (`url`, `session`, `command`, `page`). `get` returns the record with its state: `ok`, `drift` (the file changed after attach), `missing` or `not-hashed`. `reconcile` lists the drifted and missing files; with `dryRun: false` it stores the current hash of each drifted file and overwrites its saved copy with the current content (a file that is now over 1 MiB loses its copy), so the content from the time of the attach is gone. Save that copy elsewhere first when you need it.
- `wiki_claim` runs `add`, `annotate` (`reaffirms`, `updates` or `contradicts`), `correct`, `withdraw` and `get`. Writes need a `requestId` (1 to 128 letters, digits, dots, dashes or underscores) and return a receipt; a repeated request id returns the same receipt, and another request under that id is refused. `add` needs at least one evidence id and returns `reuse:<id>` when the subject already has the same statement as an active claim. `annotate` takes its own `assertionOrigin`, author, confidence and dates and inherits none of them; `reaffirms` repeats the statement (omit `text`), `contradicts` needs `text`. `correct` and `annotate` apply the fields they are given.
- `.omc/wiki/ontology.json` may add claim kinds (`claim_kinds`) and relation types (`relation_types`). While the file exists, `add`, `correct` and `annotate` must pass `expectedOntologyFingerprint`, which `wiki_status` returns. A relation claim's `relation_type` must be a row of the `## Relations` table of `SCHEMA.md` when that table exists.
- `wiki_claims` searches the live claims (active, and a confirmation only while the claim it annotates is live; a contradiction stays visible after that claim is withdrawn; a confirmation is never a hit of its own) in the modes `auto`, `raw-claim`, `source-evidence`, `find-person` and `route-question`.
- `wiki_timeline` lists the live claims, except confirmations, by `occurred_at`, `recorded_at`, `updated_at` or `due_at`, grouped by day or by source.
- `wiki_status` returns the ontology fingerprint, the counts, and the evidence that drifted or went missing.
- `wiki_lint` adds `claim-contradiction` (a `contradicts` annotation and the claim it annotates, both live), `claim-health` (no evidence, drift, missing file, missing subject or relation target page, or past `expires_at`) and `privacy-review` (a claim with recall fields that rests on private evidence). `wiki_lint {writeReports: true}` and `omc memory report` write `.omc/wiki/reports/lint.md`.
- With `OMC_WIKI_GRAPH=1`, active relation claims are edges of `wiki_graph`, except claims whose `from` or `to` page is missing, withdrawn or superseded; a `reaffirms` or `contradicts` annotation is not an edge of its own.

## Task List

Task list of this agent. Registered only when `OMC_TASK_LIST=1` is set when the MCP server starts.

### Tool

#### `task_list`

Sends the whole list as `items`, or changes it with `advance`, `done`, `drop`, and `start`, as in `update_plan`. One task is one checkable result. The task in progress carries a `note` that says what is being done and why. `drop` marks the tasks `abandoned`: a task that will not be done counts neither as open nor as done. A task may carry a `phase` (up to 80 characters, e.g. `Auth`); the answer then starts with the phase of the task in progress and how many of its tasks are done. `done`, `drop` and `start` name a task by its 1-based number or by the text of its content (up to 2000 characters); a number beyond the list, or a text that names no task or more than one, refuses the whole call, and the answer says why.

```
task_list(items=[{"content": "Write tests", "status": "in_progress", "note": "Covering the parser edge cases"}])
task_list(done=[1], advance=true)
task_list(drop=[2])
task_list(done=["Write tests"])
```

---

## Agent Result

Final report of a subagent, saved by the SubagentStop hook. Registered only when `OMC_AGENT_RESULT=1` is set when the MCP server starts.

Tool: `agent_result`.

Without `id`, lists the saved results. With `id`, returns `limit` characters (default 4000) of the report from `offset`; the footer gives the next offset. `query` reads one field of the first JSON in the report, e.g. `items.0.n`. `structured: true` returns the value the agent yielded through `agent_yield` (with `OMC_AGENT_YIELD=1`) instead of the report; `query` then reads into that value.

```
agent_result()
agent_result(id="<agent_id>", offset=4000)
agent_result(id="<agent_id>", query="items.0.n")
agent_result(id="<agent_id>", structured=true)
```

---

## Output Index

Search and read the outputs kept from compressed tool results. Registered when `OMC_OUTPUT_INDEX=1` is set when the MCP server starts, and with the `sandbox-run` group (its replies name these tools); the [compress group](#compress-on-request) registers `output_fetch` alone; the index is the `output` index (`<state root>/state/fts/output.db`), kept for 7 days. A compressed tool result (`OMC_COMPRESS_OUTPUT`) names the `sha` to read with `output_fetch`: in the marker that ends a cut, or, for a JSON cut that carries its own marker, in the line after it. A JSON result cut by its whitespace only has no marker and names no sha.

### Tools

#### `output_search`

Best hits for `query` (at most 8), each with its `sha` and kind. The text of a hit runs from the line that holds the most query words, a few characters before its first one, to the end of the hit (a reply cuts it at the bytes it has for each hit). The first chunk of a `doc:` source also shows its first line, the path or URL it was stored under, above that text, cut to 160 bytes. `source` keeps one kind (`tool:`, `run:`, `doc:`); `sort` is `rank` (default) or `recent`. `workingDirectory` picks the project whose index is read: a linked worktree has its own index, as the hook writes it, so it must be named to read its outputs.

```
output_search(query="ECONNREFUSED 5432", source="tool:")
```

#### `output_fetch`

A slice of the output of `sha` (`offset`, `limit` in characters), or the lines that match `pattern` with `context_lines` around them. `sha` also takes the `output:<sha>` ref that `recall_search` names. A `pattern` with a nested quantifier (such as `(a+)+`) is refused, because it can backtrack without a bound; the check is a heuristic. The reply names `next_offset` (where the rest starts, `null` at the end) and `total_lines`. A reply is at most 3 000 bytes.

```
output_fetch(sha="78cfb852edf4", pattern="FAIL", context_lines=1)
output_fetch(sha="78cfb852edf4", offset=100, limit=50)
```

---

## Recall

One query over the context stores. Registered only when `OMC_RECALL_SEARCH=1` is set when the MCP server starts, or when `OMC_MEMORY=1` is set and `OMC_RECALL_SEARCH` is unset (see the OMC_MEMORY section of `docs/REFERENCE.md`). The stores are the notepad, project memory, wiki, shared memory, the output index and session history; `scopes` picks some of them (default: all six). Each scope is read in parallel and asked for up to four times `limit` (at most 40) before the word filter; an async scope that runs past 3 s is named in `scope_errors`, while a synchronous read (notepad, project memory, shared memory) is not cut off. A keyword hit (notepad, project memory, wiki, shared memory) needs at least half of the query words, counted over the whole text: a query word counts when it is a word of the text, or the start of a longer word of the text (a query word of two characters or fewer must be a whole word; a CJK word counts as a substring). The output index keeps the hits its own search matched (any word, stems included), so it is not limited to half; its score is the share of the query words counted the same way, and an output hit below 0.5 is listed after the session history hits. Session history keeps only the entries that hold every query word (score 1.00), and a `recall_search` call, or the reply of one, stored in the transcript is not a hit. Hits are labelled with their scope, duplicates by normalized text are dropped, and project scopes come before session history. A scope that fails is named in `scope_errors` and the others still answer. With `OMC_MEMORY_INDEX=1` the notepad, project-memory and wiki scopes are answered by the memory index.

### Tools

#### `recall_search`

Hits for `query` (at most `limit`, 1 to 10, default 5). A reply is at most 3 000 bytes (16 000 under `OMC_MEMORY=1`, see below). Takes:

- `query`: the words to find. A keyword hit needs at least half of them.
- `scopes`: the stores to search; default all six.
- `limit`: the number of hits, 1 to 10, default 5.

Under `OMC_MEMORY=1` only (without it these arguments are not in the schema and are ignored):

- `about`: a file, issue number or component. Only wiki pages whose `about` matches it exactly are searched; the other scopes are left out.
- `as_of`: a day as `YYYY-MM-DD`, which must be a real calendar day; otherwise the wiki scope fails and is named in `scope_errors`. The decisions are returned as they held on that day. On the day a decision changed, the new decision is returned; the replaced one is returned only for the days before. The wiki scope then reads this project's wiki, the team folder and the global library; the branch wiki of a linked worktree and other projects are not read. With no decision recorded on or before the day, the reply says so. A page whose version for that day was folded out of the history is not listed, and the reply says `as_of: the history of <day> is no longer kept for <n> page(s)`; a page that cannot be read is counted as `as_of: <n> page(s) could not be read`.
- `refine`: up to 50 `ref` values of hits already shown, as the reply prints them. They are left out, and every query word is required.
- `projects`: `false` leaves out the other consented projects (default `true`). They are not searched with `as_of` or `about`.
- `phrasings`: up to four other phrasings of the query, in any language, each at most 500 characters; a fifth one is refused, and a phrasing with no words is an error. Each phrasing is searched like the query, and the hits of all of them are fused by reciprocal rank fusion. An entry is listed once, however many phrasings find it; a session or output yields one hit per fragment, and each fragment is its own entry, so the fragments of one session are listed apart, each placed by its own fused score and shown with the text of its best-ranked hit. A text that is already listed is left out. The reply keeps at most two hits of other projects, counted over the fused list.
- `type`: only entries of this type: `user`, `feedback`, `project` or `reference`. It is matched against the entry's `type:<value>` tag.
- `tags`: only entries that carry at least one of these tags, each at most 100 characters, compared case-insensitively; an empty list names none. `type` and `tags` must both hold. A hit without tags (notepad, output, session history, shared memory, directives, Claude Code notes) never passes this filter.

Each hit starts with a line such as `[1] scope=wiki ref=wiki:cache-ttl label=project score=0.83`, then its text. `label` is shown for memory hits and Claude Code notes:

- `project`: a wiki page of this project;
- `branch:<name>`: a wiki page of the branch of a linked worktree;
- `claude-notes`: a Claude Code note;
- `team`: the team folder;
- `global`: the global library;
- `project:<id>`: a page of another project that gave consent.

Hits are ordered by scope rank: notepad 0, shared memory and outputs 10, session history 20, and an output below half of the query words 30. Under `OMC_MEMORY=1` a memory hit and a Claude Code note have a tier instead, which is compared first: this project's wiki and its branch wiki 0, Claude Code notes and project memory 1, team 2, global library 3, other projects 4. Within a tier the order is the merged list, then the score. Other projects are searched only when they gave consent (`omc memory projects allow`); at most two of their hits are shown. Without consent the reply says only that other projects were not searched. A consented project whose memory location is refused (under `OMC_MEMORY=1`) is named with its reason, also when other projects were searched: `other projects: <name> skipped, memory location refused: <reason>`. A project without consent is never named.

Under `OMC_MEMORY=1` a reply is at most 16 000 bytes, and each hit keeps its whole text while the reply fits. A hit that does not fit is cut at a whole character. A hit of a wiki page, team entry, note or directive then ends with `[truncated; full text: memory_entry show id=<ref>]`; any other hit ends with `[truncated]`. The `ref` of a memory hit is the ref that `memory_entry show` opens (see the `memory_entry` section). With `OMC_PRIVATE_TAGS=1` the private blocks are left out of the hit texts.

Under `OMC_MEMORY=1` an entry whose mirrored file is missing is left out, and the reply counts the entries left out: `N entries left out: the file each one mirrors is missing. memory_entry show id=<ref> gives the reason (<refs>)` (`1 entry` for one). Only a file that is missing hides an entry; a file that cannot be read, or a path that is refused, does not. Each entry's mirrored file is checked once per call. The entries of other consented projects are not checked.

```
recall_search(query="blue green deploy")
recall_search(query="blue green deploy", scopes=["wiki"])
recall_search(query="cache ttl", as_of="2026-11-01")
```

---

## Compress on Request

Compress a file of the project, or a text, on the model's request, and read the original back. Registered with `OMC_ENABLE_TOOLS=compress` (see [Enabling Tool Groups](#enabling-tool-groups)). The cut is the one of compressed tool results (`OMC_COMPRESS_OUTPUT`): a log, search result, diff or JSON document is cut, and a text that the cut does not shrink by 20% and 1 KiB is not returned. The masked original is kept in the `output` index for 7 days and in `<state root>/state/compress/<session>/<sha12>.txt`. Each call appends a row to `<state root>/state/compress/savings.jsonl` (30 days), which `ctx_stats` sums. While the `secrets` group is on, stored secret values are masked before the text is cut or kept; when the secret store cannot be read, `ctx_compress` keeps nothing and returns no content.

### Tools

#### `ctx_compress`

Compresses `path` (a file of the project, read by the server, so its text does not pass through the model) or `content` (a text); give exactly one. The reply holds the compressed text, `hash` (12 characters), the token estimates (4 bytes per token; no tokenizer runs), the savings in percent, and the call `output_fetch {sha: <hash>}` that reads the original. The reply is at most 8 KiB: a cut text that is longer keeps its start and its end, with a line `[N bytes cut]` between them, and the savings count the bytes of the cut text the reply returns. A file outside the project is refused. A text larger than 2 MiB (after masking) is not compressed, and the reply says so. `output_fetch` belongs to the `output` category: with `OMC_DISABLE_TOOLS=output` it is not registered, so the reply omits the `retrieve` line. The original is still kept in the index and the state root.

```
ctx_compress(path="logs/app.log")
```

#### `ctx_stats`

Sums of `ctx_compress`: compressions and bytes before and after, for the session (`scope="session"`, the default) or for every session in the savings log (`scope="all"`). The session is `OMC_SESSION_ID`: the savings row and the stored original carry it. Without `OMC_SESSION_ID` the calls write the session `unknown`, and `scope="session"` counts every session instead; the reply says so. `OMC_COMPRESS_STATS=off` hides this tool; `output_fetch` stays.

```
ctx_stats(scope="all")
```

---

## Media Memory

Registered only when `OMC_MEDIA_MEMORY=1` is set when the MCP server starts. What is recorded, and when the policies run, is in [REFERENCE](./REFERENCE.md#media-memory-opt-in).

### `media_memory_recall`

Recalls what the session media memory holds for one media handle (`media:<8 hex>`) that a Read of the file issued: the type, size, OCR, probe and transcript text. The arguments are `handle`, an optional `session` that holds the handle, and `includeHistory` (default `false`, the current version only). Without `session` the tool looks in `CLAUDE_CODE_SESSION_ID` first, then in the other sessions of the project, and refuses when more than one of them holds the handle. Copies of one content are answered together, each under its name. An argument it does not know is refused. The answer is framed as untrusted data and bounded to 16 KB.

## CodeGraph

Questions about the project's code graph, answered by the local [CodeGraph](https://github.com/colbymchenry/codegraph) CLI. Registered only when `OMC_ENABLE_TOOLS` names the `codegraph` group. The tool is read-only: it never indexes, so run `codegraph init` in the project first. It runs the `codegraph` executable from `PATH`, or the one named by `OMC_CODEGRAPH_BIN`, which must be the absolute path of an existing executable file. Each run has a 60-second limit. On Windows the CLI must be a native `codegraph.exe`: an npm `.cmd` shim cannot be started without a shell. A `.cmd` or `.bat` named by `OMC_CODEGRAPH_BIN` is refused, and a `codegraph` on `PATH` that is only a shim is reported as not installed.

### Tool

#### `codegraph`

Operations: `explore` (context for a question), `search` (symbol search, `limit` from 1 to 100, default 10), `callers` and `callees` (`limit` from 1 to 100, default 20, the CLI default; a cut list says how many exist), `impact` (blast radius of changing a symbol; a cut result is marked as partial), and `status` (index health). A symbol the CLI does not know is returned as the CLI's own text. `callers`, `callees`, `impact`, `search` and `explore` need `target`. `maxFiles` (1 to 100) caps the source files that `explore` includes. Answers are capped at 24 KB and marked as untrusted data.

```
codegraph(op="callers", target="parseConfig")
codegraph(op="status")
```

---

## Semantic Index

Finds project code by meaning. The index is off by default. `OMC_SEMANTIC_INDEX=1` registers the `semantic_search` tool when the MCP server starts, enables `omc index build`, and makes SessionStart build the index in a background process. With the switch off, or with the `semantic` group named in `OMC_DISABLE_TOOLS`, no process starts and no file is read for the index.

### Settings

| Variable | Meaning |
|----------|---------|
| `OMC_SEMANTIC_INDEX` | `1` turns the feature on |
| `OMC_SEMANTIC_PROVIDER` | `ollama` (default) or `openai-compatible` |
| `OMC_SEMANTIC_BASE_URL` | Server root. Default `http://127.0.0.1:11434` for Ollama; required for `openai-compatible`. Plain `http` is accepted only for the literal addresses `127.0.0.1` and `[::1]`; any other host needs `https` (`localhost` counts as another host) |
| `OMC_SEMANTIC_MODEL` | Embedding model name. Required |
| `OMC_SEMANTIC_API_KEY` | Sent as a bearer token when set. Read from this variable only, never from another provider's key |

With a remote provider the masked text of the project leaves the machine. With Ollama on a loopback address it stays local.

### What is indexed

Text files under the project root. Left out: matches of `.gitignore` and `.omcignore` (only the root files are read; the patterns are `*`, `?`, `**`, `[...]` classes, a leading `/`, a trailing `/` and `!`; backslash escapes are not supported), `node_modules`, `dist`, `.git`, `.omc`, `secrets` and `.ssh` directories, `.env*` and `*.env` files, private keys and certificates (`id_rsa`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `*.jks`), credential files (`.npmrc`, `.netrc`, `.pgpass`, `.git-credentials`, `.htpasswd`, `.pypirc`, `*.tfstate` and `*.tfstate.*`, `credentials*`, `secrets*`), binary files and files over 1 MB. Symbolic links are not followed.

Chunks have at most 1000 characters. JavaScript, TypeScript, Python, Go, Rust and Java files are cut at functions, classes and methods; other files are cut at line breaks, and only a line longer than 1000 characters is cut inside. Secrets are masked before the text is embedded and stored.

The index is `<omcRoot>/state/semantic-index/index.db`. A root whose state directory is not its own `<root>/.omc` (repositories under a workspace marker, a submodule and its superproject, a centralized state directory) keeps its file in a subdirectory whose name is a hash of the root's real path; a root that owns its state directory keeps `index.db` directly. The first build fixes the model and the vector size. Changing either one needs `omc index clear`.

One build per project runs at a time, whether it is the automatic build or `omc index build`; the automatic one stops after 15 minutes, keeps the files it finished, and the next session goes on. A build whose lock is held by a live build does not start. A lock that nobody has touched for 17 minutes is taken over. The automatic build refuses the home directory and the filesystem root, and records why. A failed automatic build is recorded and shown by `omc index status` and by `semantic_search` on an empty index; a successful manual build clears that record.

### Commands

- `omc index build`: embeds the changed files (needs `OMC_SEMANTIC_INDEX=1`); exits 1 with `another build is running` while another build of the project holds the lock.
- `omc index status [--json]`: files, chunks, model, vector size, time of the last run, whether a build is running, and the failure of the last automatic build if there was one.
- `omc index clear`: deletes the index; exits 1 with `another build is running` while a build holds the lock.

### Tool

#### `semantic_search`

Hits carry the path, the line range, the score and a snippet of at most 800 characters, framed as untrusted data. `limit` is 1 to 50 (default 10); `path` keeps only files under a prefix. For a structural question, such as a symbol or its callers, use `ast_grep_search` or `codegraph`.

```
semantic_search(query="user login token", limit=5, path="src/auth")
```

---

## Sandbox

Run code outside the context window. Registered only when `OMC_ENABLE_TOOLS` names the `sandbox-run` group (see [Enabling Tool Groups](#enabling-tool-groups)). The tools run in a child process of the project directory with a 30 s limit; `OMC_DISABLE_TOOLS=sandbox-run` hides them. A large output is kept in the output index as a `run:` source (the same index as `output_search` and `output_fetch`, kept for 7 days); `output_search` and `output_fetch` are registered with this group too, to search and read it back; `OMC_OUTPUT_INDEX=1` registers them without the group. An output that repeats is kept once, dated by its last run, and `intent` and `queries` search only the outputs of their own call.

### Tools

#### `sandbox_run`

Runs `code` as `python`, `node` or `bash`. An output of up to 3 000 bytes, with its exit status, comes back whole. A larger output comes back as its best chunks for `intent` (or its head and tail when `intent` is not given), with the `sha` of the stored output: read the rest with `output_fetch(sha=...)`. A failing program adds its exit code; a timed-out one is an error. With `OMC_ROLE_BASH_GUARD=deny`, a calling agent with a role profile is refused a `python` or `node` run (the profile cannot read the program), and its `bash` run is read under the profile as the same command would be; see [Role Bash guard](HOOKS.md#role-bash-guard-pre-tool-enforcermjs).

```
sandbox_run(language="python", code="print('x'*100000+'NEEDLE')", intent="NEEDLE")
```

#### `sandbox_batch`

Runs up to 10 `commands` as bash, in order (30 s each). Each output goes to the output index. The reply gives each command's exit code, its `sha` and the head of its output; `queries` (up to 5) then list their hits among these outputs.

```
sandbox_batch(commands=["npm test", "git status"], queries=["FAIL"])
```

#### `store_add`

Indexes a project file, a project directory (up to 200 text files; hidden entries and `node_modules` are skipped) or an `http(s)` URL as `doc:<label>` sources of the output index. Give exactly one of `path` and `url`. A URL is checked before each request, redirects included: its host name is resolved, every address it resolves to must be public (loopback, private, link-local, `100.64.0.0/10`, multicast and reserved addresses are refused; an IPv6 address that embeds an IPv4 address is judged by that IPv4 address), and the connection goes to the checked address, not to the name. A reply that is not text, one with a `content-encoding` other than `identity` (the request asks for `identity`), one over 2 MB, or one with an HTTP error is refused. Storing the same label and path (or URL) again replaces the old version (a URL is stored under the URL given, whatever it redirects to, and its text starts with the address it finally came from): a changed text is indexed again and the old one is no longer found by `output_search`; an unchanged text is kept once, its `created` time is renewed, and the reply says `already indexed`.

```
store_add(path="docs", label="docs")
store_add(url="https://example.com/notes.md", label="notes")
```

#### `sandbox_run` with `source`

With `OMC_STORED_SOURCE=1` set when the server starts, `sandbox_run` takes `source`, a saved result that the program reads from the file named by `OMC_SOURCE`: `sha:<sha>` (an output named by its `sha`, of a run or of a compressed tool result), `doc:<label>` (the documents that `store_add` indexed under the label: for each path its newest version, oldest first, each without its `[path]` line; several documents follow one another, one newline apart, so a label with one document gives that document as it is, e.g. JSON or CSV) or `agent:<id>` (the saved report of a subagent; needs `OMC_AGENT_RESULT=1`; a report that was cut when it was saved is refused). The file is read-only and is removed after the run; only the program's output comes back. A source is limited to 64 MiB in UTF-8 bytes; `OMC_STORED_SOURCE_MAX_BYTES` sets another limit. The sources are read from the project of the server only.

```
sandbox_run(language="bash", code='grep -c "^ERR" "$OMC_SOURCE"', source="sha:78cfb852edf4")
```

---

## Desktop

Reads a desktop window through the accessibility tree and acts on one element of it. Registered only when `OMC_DESKTOP=1` is set when the MCP server starts. Linux with X11 only: it needs python3-gi, gir1.2-atspi-2.0 and AT-SPI enabled, and `xdotool` for `click` and `key`.

Tools: `desktop_observe` and `desktop_act`.

- `desktop_observe(window, maxDepth?)` reads the tree of a top-level window by its title. `maxDepth` (1 to 100) reads only that many levels, the window counting as level 1, so `maxDepth=2` gives the window and its children; without it the whole tree is read. The first call, or a call the tree cannot be diffed for, returns `mode: "full"` with a `reason`; later calls return `mode: "diff"` with the changed elements, or `mode: "no_change"`. An element with an action, or focusable or editable, carries a `token`.
- `desktop_act(token, action, text?, keys?, foreground?)` acts on the element of a token from the last observation of its window. `action` is `invoke`, `focus`, `set_text` (needs `text`), `click` or `key` (needs `keys`, in xdotool syntax). A token of an element that was removed or changed is refused with `element_stale` before anything is sent. The confirmation carries `target`: the role and the name of the element acted on.

Limits:

- An element is identified by its position in the tree (the application and the index path), not by an object id. A token stays valid while the content at its position is unchanged, so an element that moves into the position of a removed one is acted on. `desktop_act` checks the role and the name again when it runs.
- A text longer than 1000 characters, or a name longer than 200, is cut. The element then carries `textTruncated` or `nameTruncated` and a digest of the whole value.
- A window of more than 2000 nodes, or one whose child or node could not be read (an application that does not answer is left out), gives `complete: false`: that tree has no tokens and is no base for a diff. Each AT-SPI call gives up after 2 s.
- An observation over 512 KiB is refused with `too_large`; observe again with `maxDepth` to narrow it.
- A helper that does not finish in 10 s is `backend_unavailable`. An action that does not finish in 10 s is `action_unknown`: it may have been applied, so observe before repeating it.
- `click` and `key` act on the screen, not on the element. The input goes to whatever is at that point or to the focused window. They raise the window of the element by default (`foreground: true`); `invoke`, `focus` and `set_text` do not, unless `foreground` is set. A `click` is refused, before any input is sent, when the element is not showing, has no size, is off the screen, or is not the element on top at its centre (`write_not_applied`).

```
desktop_observe(window="Notes")
desktop_act(token="<token>", action="set_text", text="hello")
desktop_act(token="<token>", action="key", keys="ctrl+s")
```

---

## Wish List

Notes for a person, kept per project in `.omc/state/wishes.jsonl`. Registered only when `OMC_WISHLIST=1` is set when the MCP server starts. The hooks read the same switch: `OMC_WISHLIST=1` must be set for them too, because the `keyword-detector` hook counts the user turns. A hook that returns early (`DISABLE_OMC`, `OMC_SKIP_HOOKS` naming `keyword-detector`, a team worker, an empty hook input) counts no turn. Without a counted turn the one-new-wish-per-turn limit does not reset: after one new wish, the next one is refused until a counted turn; with the hooks not running at all, that is every wish after the first. The 20-open limit applies in all cases. A wish never blocks work and never sends a notification.

### Tool

#### `wish_capture`

Records one wish: `wish_key` (a stable slug, `[a-z0-9:_-]`, up to 80 characters), `kind` (`question`, `decision`, `review` or `idea`), `text` (up to 300 characters) and `evidence` (a commit, `file:line` or PR, required). At most one new wish is accepted per user turn; a repeated `wish_key` updates that wish. A done or dropped wish stays closed when its key is captured again: its text is updated, its status is not. The reply status is `accepted`, `duplicate`, `wish_limit_turn` or `wish_list_full` (20 open wishes).

```
wish_capture(wish_key="ux:menu", kind="question", text="Keep the side menu?", evidence="src/menu.ts:3")
```

`omc wish list [--json]` shows the open wishes, `omc wish done <wish_key>` and `omc wish drop <wish_key>` close them. With `OMC_ATTENTION=1`, `omc attention` shows them in a `wishes` section that does not change the queue.

#### `ask_later`

Records a question for the user with the working assumption the work goes on with: `question` and `assumption`, up to 300 characters each. The call returns at once with an `ask_id`; the work does not wait. The answer reaches the asking session or agent through the hooks: the next tool call of the asking agent (PostToolUse), or the next prompt of the asking session (UserPromptSubmit). An agent that has ended gets its answer through its parent session, marked as such. A session that has ended gets its answer in the next main conversation of the project, marked with the session that asked. Before an irreversible action, the agent uses the ordinary question tool and waits; a subagent cannot use it and ends with its NEED line. At most 100 asks may be open; an ask older than 14 days does not count. The reply status is `accepted` or `ask_list_full`.

```
ask_later(question="Keep the old API?", assumption="Keep it; the change is additive")
```

Questions and answers are stored under the state root of the repository's primary worktree, so every worktree shares them. The secrets of the known patterns are masked when stored (the existing redaction of tool output). The owner of an ask (its session and agent) is written by the PostToolUse hook of the `ask_later` call, not by the tool: the model cannot name another session. Without that hook the ask is listed while it is open, and its answer goes to the next main conversation of the project, marked as having no recorded asker.

`omc answer` lists the open questions with their ids, and the files it cannot read. `omc answer <ask_id> <text>` stores the answer of the user, once, up to 1000 characters. Text that starts with `-` goes after `--`; `-` reads the answer from stdin. The line it prints says who the answer goes to. Writing needs the user's terminal, and a command that an agent runs (the host sets `CLAUDECODE` or `CLAUDE_CODE_SESSION_ID` in its Bash) is refused. A script the user runs passes `--from-script` and skips both checks. `omc answer --drop <ask_id>` rejects an open question: no answer is handed over for it.

A hook confirms an answer after it wrote its output. An answer that is not confirmed within 60 seconds goes back to the pool, and its repeat says that it may have been handed over before. The hook output quotes the question as the asker's data, with angle brackets and control marks removed, and labels the answer as the answer of the user of this computer. The Stop of the asking session names its open questions once, in a system message; a Stop never blocks for them. With `OMC_WISHLIST=1`, `omc attention` lists them in a `questions` section that does not change the queue.

With `OMC_WISHLIST=1`, the start of the main session (startup, resume or clear, not compact) shows the open questions of its project to the person, not to the model: the three oldest of the last 14 days, each with the command that answers it, written for your platform's shell, and `+N more: OMC_WISHLIST=1 omc attention --agents` (on win32 `$env:OMC_WISHLIST='1'; omc attention --agents`) when there are more. `omc attention --agents` lists the open questions of every project that has one whose directory still exists, also of projects with no session running, so they are found after a restart.

---

## Stuck Report

An agent that is blocked and cannot make progress on its own calls `report_stuck`. Registered only when `OMC_REPORT_STUCK=1` is set when the MCP server starts. The standalone server (the one the plugin starts) and the in-process server (`createOmcSession()`) both take their tools from the same registry, so both register it. Without the switch the tool does not exist, and `OMC_DISABLE_TOOLS=stuck-report` hides it.

Tool: `report_stuck`.

Takes `category` (`looping`, `cannot_do_request`, `invalid_tool_or_credential`, `missing_context`, `repeated_tool_failure` or `task_failure`) and an optional `detail`: one factual sentence, cut to 300 characters at a word boundary. Answers `Recorded.` and appends one row to `<state root>/state/sessions/<session id>/stuck-reports.jsonl`. The session id comes from `OMC_SESSION_ID`; without it the row goes to `<state root>/state/stuck-reports.jsonl` with a `ppid` field (the process that started the server), and the owner notice names the session `unknown`. With the off-record switch on (`OMC_OFF_RECORD=1`, or `OMC_MEMORY=1` while `OMC_OFF_RECORD` is unset) and no session id, no owner notice is sent (the row is still written). The report never changes the work or a decision.

The owner is notified only when the `agent-stuck` event is enabled under `events` in the notification config (`{"events": {"agent-stuck": {"enabled": true}}}`); an enabled platform alone does not send it. The event is sent at every verbosity level, because it is explicit. At most one notice is sent per session and category per server process; later reports in that category are still recorded. No OMC command reads either `stuck-reports.jsonl` file; the owner reads them directly.

```
report_stuck(category="looping", detail="The same grep ran three times with no new result.")
```

---

## Skills

Internal skill management tools used by the runtime to load and list available skills.

### Tools

#### `load_omc_skills_local`

Deprecated: use `list_omc_skills`. It still runs and is removed in the next major.

Loads skills from the local project directory (`.omc/skills/`). With `security.disableProjectSkills` it loads none and says why.

```
load_omc_skills_local()
```

#### `load_omc_skills_global`

Deprecated: use `list_omc_skills`. It still runs and is removed in the next major.

Loads skills from the global user directory (`~/.claude/skills/`).

```
load_omc_skills_global()
```

#### `list_omc_skills`

Lists all available OMC skills (built-in + local + global).

```
list_omc_skills()
```

---

## Deepinit Manifest

Manages the manifest for incremental AGENTS.md regeneration. Compares directory file lists to detect structural changes, enabling the `deepinit` skill to only regenerate documentation for directories that have changed.

### Tool

#### `deepinit_manifest`

Manages the deepinit manifest with three actions.

**diff** — Find directories with structural changes since last generation:

```
deepinit_manifest(action="diff")
```

**save** — Persist the current directory structure as the new baseline:

```
deepinit_manifest(action="save")
```

**check** — Validate the existing manifest:

```
deepinit_manifest(action="check")
```

Used internally by the `deepinit` skill (`/oh-my-claudecode:deepinit`) to enable incremental AGENTS.md regeneration instead of full re-scans.

---

## Path Tools (opt-in)

Registered only when `OMC_ENABLE_TOOLS` names the `path` group (see [Enabling Tool Groups](#enabling-tool-groups)).

#### `oc_path`

Reads or edits one value in a `.json`, `.jsonc`, `.jsonl`, `.yaml`, `.yml` or `.md` file by its `oc://` address. The file kind comes from the extension. A file that is not valid UTF-8 is refused and left unchanged. The tool works only inside the project root when tool paths are restricted.

Addresses are `oc://FILE/section/item/field`:

- JSON, JSONC and YAML: `section` and `item` are keys or array indexes; `$first` and `$last` select the first and last entry.
- JSONL: `section` is the line, `L3` for line 3. A predicate such as `[event=tool_call]` selects lines. `oc://FILE/+` appends a line.
- Markdown: `oc://FILE/[frontmatter]/key` is a frontmatter key. `oc://FILE/section/item/field` is a list item `key: value` field under a `##` heading, where `section` and `item` are heading and item slugs. When two sections (or two items in one section) share a slug, or a slug is empty, the address uses `#N`, the zero-based position, and `find` reports that form.

Actions:

- `resolve`: the value at the address.
- `find`: every match of a pattern. Patterns accept `*`, `**`, `{a,b}`, `[key=value]` predicates and `$first`/`$last`. The output is capped at 4000 bytes; the rest is counted. A key that contains the marker `***` is listed as it is; only `set` refuses the marker. `resolve` shows a stored `***` as `[REDACTED]`, also in a value that holds `***` without being masked.
- `set`: replaces the value. The new value is coerced to the type of the existing value. With `valueJson: true` the value is parsed as a JSON value instead, which is how a JSON, JSONC or JSONL leaf that is `null`, an object or an array is replaced: without it, a `null` leaf accepts only the text `null`, and an object or array leaf cannot be replaced. A value that carries the masking marker `***` is refused, and so is a key that carries it. An integer beyond 2^53 is refused in JSON, JSONC and JSONL, as in YAML. With `dryRun: true` the tool returns the unified diff and leaves the file unchanged. Comments, trailing commas, the BOM and line endings outside the edited value are kept. In YAML, a scalar value is replaced in its own source text and the rest of the file is kept; a collection value, multi-line text, or a scalar edit that does not re-parse to the same document rewrites the whole file with the `yaml` library's default formatting. A `+` insertion into YAML also rewrites the whole file that way. A YAML value is read as JSON when it parses, so `1.10` is written as `1.1` and a quoted `"1.10"` keeps its text; a number that YAML cannot hold exactly, at any depth of the value, is refused. The output of `resolve` and the dry-run diff is capped at 16000 bytes; the rest is counted. In JSON and JSONC, an inserted member or element is formatted on its own; the bytes around it are kept, and a line comment that ends the previous member's line stays on that member. An element inserted at index 0 of a multi-line array starts a line of its own, with the indentation of the first element.
- `validate`: the file parses (JSON, JSONC, YAML) with nothing after a JSON or JSONC root value, every JSONL line is exactly one JSON value, or the Markdown file is read.

```
oc_path(action="set", address="oc://config.jsonc/plugins/github/enabled", value="true", dryRun=true)
oc_path(action="find", address="oc://session.jsonl/[event=tool_call]/name")
oc_path(action="set", address="oc://note.md/[frontmatter]/title", value="Plan")
```

## Edit

Edits project files in one call. Opt-in: register it with `OMC_ENABLE_TOOLS=edit`.

#### `edit_file`

Edits one or more files. A section starts with `[PATH#TAG]` (hashline) or `@@:open PATH` (find). TAG is the 4-character tag that the Read hook shows when `OMC_HASHLINE=1`. Hashline operations: `PUT N.=M:`, `PUT <N:`, `PUT >N:`, `PUT N*:`, `CUT N.=M`, `CUT N*`, `REM`, `MV DEST`. Find operations: `@@:find` with `@@:rep`, `@@:repn`, `@@:before` or `@@:after`.

The opt-in write guards judge every path that a call names in its sections (`OMC_PLANNER_WRITE_GUARD`, `OMC_PLAN_PHASE_WRITE_GUARD`, `OMC_GENERATED_FILE_GUARD` and the `/dev` check of `OMC_SHELL_CHECKS`). Every section is parsed and checked before any file is written. A call that fails validation writes nothing; an I/O error while the files are written, or a file or MV target that changes after the check, can leave the sections written before it. `MV DEST` is refused when DEST exists, lies outside the project, or is named by another section of the call. Errors name their kind: `stale_tag`, `unseen_lines`, `overlap`, `out_of_range`, `no_match`, `ambiguous_boundary`, `no_change`, `parse`, `invalid_utf8`. `dry_run` shows the result without writing. A UTF-8 BOM at the start of a file is kept. The tag and the line numbers are taken without it, the same text the Read tag is taken over. A written file keeps its mode and owner; a file with other hard links is refused with `path`, since the write would split them. A file with mixed CRLF and LF line endings is refused. A write error names the files that were already written, and MV targets are compared case-folded. The tag check is always on: `OMC_HASHLINE=1` decides only whether a Read shows its `[PATH#TAG]` line, so a model without that line needs the tag from another source. The find format (`@@:open`) needs no tag. `edit_file` is an MCP tool: Claude Code's permission rules for Read, Edit and Write do not apply to the paths it names, and its replies show lines of those files. The OMC guards above are the only path policy it has.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_HASHLINE` | unset | `1` adds the `[PATH#TAG]` line to Read results. edit_file checks the tag against the file and refuses an anchor on a line longer than 2000 characters, which a Read cuts. |
## Debug

Drives one Debug Adapter Protocol (DAP) session: a program is launched or attached, run to breakpoints, stepped, and inspected. The tool is an opt-in group ([Enabling Tool Groups](#enabling-tool-groups)). Program output, variable values and evaluation results are returned as untrusted data, capped at 16 KB per result.

One session is live at a time. A session that stays idle for 10 minutes is closed, and the MCP server closes it when it stops. Each action has a `timeout` in seconds (5 to 300, default 30); `continue`, the step actions and `pause` return `timedOut: true` when the program does not stop within it.

### Tools

#### `debug`

One tool with an `action` field:

- Session: `launch` (`program`, `args`, `cwd`, `adapter`), `attach` (`pid` or `port`, `adapter`), `sessions`, `terminate`. `terminate` ends a launched program with its session; for an attached session it detaches and leaves the process running.
- Run control: `continue`, `step_over`, `step_in`, `step_out`, `pause`.
- Breakpoints: `set_breakpoint` and `remove_breakpoint` (`file` with `line`, or `function`, with `condition`); `set_instruction_breakpoint` and `remove_instruction_breakpoint` (`memory_reference`); `data_breakpoint_info` (`name`), `set_data_breakpoint` and `remove_data_breakpoint` (`data_id`). A data breakpoint stops on writes only: `set_data_breakpoint` is refused for a data id whose `data_breakpoint_info` lists access types without `write`.
- Inspection: `threads`, `stack_trace`, `scopes` (`frame_id`), `variables` (`variable_ref` or `scope_id`), `evaluate` (`expression`), `disassemble` (`instruction_count`, `memory_reference`), `read_memory` and `write_memory` (`memory_reference`, `count`, or base64 `data`), `modules`, `loaded_sources`.
- Other: `output` (the program output kept for the session), `custom_request` (`command`, `arguments` as JSON), which refuses the requests the other actions send (`launch`, `attach`, `continue`, the step and pause requests, `disconnect`, `configurationDone` and the set-breakpoint requests), so the session state stays in step with the adapter.

A `launch` without `adapter` picks an adapter by the file extension of `program`, preferring the one whose root marker (`go.mod`, `Cargo.toml`, `pyproject.toml`, `package.json`, and others) lies above the program. An action the adapter does not support returns an error that names the capability (for example `supportsReadMemoryRequest`).

Code navigation and diagnostics for the same code are the LSP tools, which are not in this group: `lsp_find_references`, `lsp_diagnostics`, `lsp_rename`, `lsp_code_actions` and `lsp_code_action_resolve`.

### Adapters

Built-in adapters: `gdb`, `lldb-dap`, `codelldb`, `debugpy`, `dlv`, `rdbg`. Each needs its program on `PATH`; a missing one is an error with the install hint.

JavaScript and TypeScript have no built-in adapter. A `.js` or `.ts` program matches none, and a `js-debug` adapter defined in the user `dap.json` is not verified: the client does not answer the `startDebugging` request that such an adapter sends to open the debugged program's session, so breakpoints do not bind. Debugging Node code is not part of this tool yet.

An attach by pid passes the pid as `processId` to `debugpy` and `dlv`, and as `pid` to the other built-in adapters. An attach by port to `debugpy` passes `connect: {host, port}`; the other adapters get `host` and `port` at the top level.

Adapters are defined in `dap.json` in the OMC home directory (`OMC_HOME`, or the XDG config directory). The file has the form `{ "adapters": { "<name>": { "command": "...", "args": [], "connectMode": "stdio", "fileTypes": [".py"], "rootMarkers": [], "launchDefaults": {}, "attachDefaults": {}, "acceptsDirectoryProgram": false, "skipAttachRequest": false } } }`. The fields are optional except `command` for a new adapter. `connectMode` is `stdio` (default), `tcp` (the adapter listens on a loopback port that replaces `${port}` in `args`), or `socket` (the adapter listens on a unix socket path that replaces `${socket}`).

A `.omc/dap.json` file in the project is not read for adapters. A project cannot change the command, the arguments or the launch and attach defaults of an adapter, because those decide what runs on the user's machine. The tool warns on stderr that the file is ignored, and only the user file defines adapters.

---

## Patch

`apply_patch` edits several project files in one call, and `apply_patch_undo` reverts that call. Both tools are in the opt-in `patch` group: set `OMC_ENABLE_TOOLS=patch`.

### Tools

#### `apply_patch`

Takes `input`, the whole patch from `*** Begin Patch` to `*** End Patch`. A patch adds, deletes, updates and moves files. A hunk's context is matched against the lines of the file. A line given after `@@` picks the place when the context occurs more than once.

The whole patch is planned in memory first: when a hunk or an operation fails, no file is written, and the error names the file and the hunk. The original bytes of each changed file are stored under `state/patch-undo/<project-root-hash>/<id>/` in the OMC state directory of the project, so the change can be reverted; repositories that share a workspace `.omc` directory cannot undo each other's patches. The project keeps its 50 newest undo records: saving a newer one removes the oldest, so `apply_patch_undo` reaches back 50 patches. A record also goes when it is undone or when its own patch fails. The 50 is a fixed count, not a size cap: the copies hold the whole original bytes of each changed file, so a patch on a large file costs that much for as long as its record is kept.

Paths are relative to the project root. A path outside the project, a symlink that leads outside it, and a path inside `.git` are refused, whatever `OMC_RESTRICT_TOOL_PATHS` says. A patch has at most 64 operations and 1 MiB of text.

#### `apply_patch_undo`

Takes `id`, the id that `apply_patch` returned. Changed files get their original bytes back, and files the patch added are removed. `/rewind` tracks only the edit tools of Claude Code, so use this tool to undo `apply_patch` changes.

## Encoding

Set `OMC_ENABLE_TOOLS=encoding` to register the encoding tools. They read and edit text files in any encoding (Shift_JIS, Windows-1251, UTF-16 with a byte order mark, and others), and write back the encoding the file had. Use `text_edit` when Edit refuses a file that is not valid UTF-8.

### Tools

#### `text_read`

```
text_read(path="src/legacy.txt", offset=1, limit=200)
```

Shows the file with a header line (`encoding`, `eol`, `bom`, `confidence`, line range) and numbered lines. The encoding comes from a byte order mark, then from valid UTF-8, then from a statistical guess. A guess below 0.6 confidence is refused: pass `encoding` to name the encoding.

#### `text_edit`

```
text_edit(path="src/legacy.txt", old_string="abc", new_string="xyz", encoding="Shift_JIS")
```

Replaces `old_string` once (or every match with `replace_all`) and keeps the encoding, byte order mark, line ends and file mode. The file must lie inside the project. The edit is refused when `new_string` has a character the encoding cannot hold, when the file does not decode and encode back to the same bytes, or when its encoding was only guessed; pass `encoding` to name it.

---

## Hindsight

Memory tools over a Hindsight memory server. They are registered only when the `hindsight` group is named in `OMC_ENABLE_TOOLS` (see [Enabling Tool Groups](#enabling-tool-groups)). They need `OMC_HINDSIGHT_URL`: without it, each call returns an error that names the variable.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_HINDSIGHT_URL` | none (required) | Base URL of the server. `https://` for any host; `http://` only for `localhost`, `127.0.0.1` or `::1`. |
| `OMC_HINDSIGHT_API_KEY` | none | Sent as `Authorization: Bearer`. Masked in error text. |
| `OMC_HINDSIGHT_BANK` | project identifier | Memory bank. The default is the project identifier with each character outside `[A-Za-z0-9_-]` replaced by `-`, so two projects with the same directory name get different banks. |
| `OMC_HINDSIGHT_TIMEOUT_MS` | `30000` | Request timeout in milliseconds. A request without an answer in time is an error. |

### Tools

#### `hindsight_recall`

Searches the bank for memories that match a query. The matches are returned as untrusted text, cut to 8 KB.

#### `hindsight_retain`

Stores a memory in the bank, with an optional context.

#### `hindsight_reflect`

Asks the server to answer a question from the memories in the bank. The answer is returned as untrusted text, cut to 8 KB.

A reply larger than 8 MiB is an error. Memories are only read and written when a tool is called: nothing is recalled or saved automatically.

---

## Archive

Reads zip, tar and tar.gz archives without unpacking them to disk. Opt-in: registered only when `archive` is named in `OMC_ENABLE_TOOLS` (see [Enabling Tool Groups](#enabling-tool-groups)).

### Tool

#### `archive_read`

Lists and reads a zip, tar, or tar.gz archive. A zip is read from its central directory only, and an entry is inflated when it is read. A tar is read from its headers, and an entry's bytes are read from the file only when that entry is read. A tar.gz is inflated again on each call, up to 64 MB, so paging through a large tar.gz re-inflates it each time. Each call opens the archive again; nothing is cached between calls. An entry over 16 MB is refused when it is read; the listing and the other entries still work. Entry paths that are absolute or climb out with `..` are refused, encrypted entries are refused on read, and binary entries return only their size. Archives over 256 MB are refused (a tar.gz over 65 MB is refused before it is read), and so are archives with more than 8192 entries. A tar pax or GNU long-name header over 1 MB is refused before it is read.

A text file or a listing is paged. A page holds at most 32 KB and ends with a line that names the `offset` to continue from. `offset` and `limit` choose the first line or listing index and the most lines returned.

```
archive_read(path="dist/build.zip")
archive_read(path="dist/build.zip", entry="docs/readme.txt")
archive_read(path="dist/build.zip", entry="docs/readme.txt", offset=200, limit=50)
```

---

## Provider Effects

`effect_commit` sends one protected external effect (for example a release or a merge) to a provider command. The provider checks its current policy, then performs the effect or refuses it, and returns a receipt. The journal in `.omc/state/effects/` keeps one record per effect id. It holds the provider's receipt and hashes only, never the arguments.

Set `OMC_ENABLE_TOOLS=effect`, `OMC_EFFECT_ACCEPT=1` and `OMC_EFFECT_PROVIDER_CMD` to the provider command. The command reads one JSON request on stdin: `{"op":"describe"}`, `{"op":"accept","effect_id","binding"}` or `{"op":"query","effect_id","binding"}`. It writes one JSON answer on stdout. Its standard error is not read.

The PreToolUse hook reads `.omc/effect-accept.json` when it exists: a JSON array of rules `{ "tool", "match", "effect_kind", "require"?, "owner_authorization_ref"? }`. A Bash, Monitor, PowerShell or `mcp__*` call whose tool matches and whose string arguments contain `match` is denied before it runs and must go through `effect_commit`. A Bash rule also covers a Monitor call, which takes its command the same way. A call that writes the rules file is denied too, because only the owner edits it. A write to the project's `.omc`, its state (`.omc/state`) or its journal (`.omc/state/effects`) is refused even without effect state, unless it only removes such a path or moves something out of it: a `cp`, `mv`, `tar`, `rsync`, `ln` or `install` into one of them is refused, so a first journal record cannot be forged. The removal or cleanup of the state is refused only while effect state exists: the rules file or the journal (`.omc/state/effects`) of the project's `.omc`, or of any other `.omc` directory that a Bash, Monitor or PowerShell call names (named by its words and by every path-like token of its text, including the text of a quoted script or a here-document body, a PowerShell path being read with `/` for each `\`; resolved against the project directory and against each `cd`, `pushd`, `Set-Location` or `git -C` target of the same command). A removal, move or write whose path is a value the guard cannot read (an expansion other than `$HOME` or `$PWD`, a command substitution, `~user`) is refused while effect state exists; a write counts only when that path names `.omc` or `state/effects`, and a redirection to a descriptor (`>&1`, `2>&1`) or to `/dev/null` (PowerShell `$null`) is no write only when every command of the call reads (`cat`, `grep`, `ls`, `jq`, `Get-Content`; `cd`, `pushd` and `Set-Location` only change the directory) or is a plain `git commit`; beside any other command it counts as a write. An arrow `->` or `=>` is text only in a plain Bash `git commit` or `grep`; in PowerShell and in every other command it is a redirection. A `cd` or `git -C` to such a value is refused only when the same command also removes, moves, cleans or writes under `.omc` or the journal. The verb of a command decides a removal once a wrapper (`sudo`, `env`, `nohup`, `nice`, `timeout N`) and a directory (`/bin/rm`) are set aside; `xargs` and `find` count when one of their arguments is a removal verb, or a word of a script that a shell `-c` runs there (`find . -exec sh -c 'rm ...'`); `find . -exec grep "git rm" {} +` is a read, and a flag such as `--rm` does not. A `find` without a root searches the working directory. A removal of a directory that holds the journal, or the file the rules file links to, such as `find . -delete` at the project root or `rm -rf config` when the rules file links into `config`, is refused while effect state exists; a removal is read from every directory the call runs in, after `cd`, `pushd`, `Set-Location` or `git -C`. A removal or a move whose operand is a `.omc`, its state or its journal named through a glob or a brace above it (`rm -rf ../*/.omc`, `rm -rf ../*/.omc/state`, `rm -rf ../*/.omc/state/effects`) is refused while effect state exists, whatever the policy-directory pattern says: the glob is not read. Only one shape passes a removal while effect state exists: `find <literal root> -type f -name <pattern> -delete`, or the same with `-exec rm [-f] {} +` or `-exec rm [-f] {} \;`, with no other argument. The root is one literal path that is not an option and has no `..` part. The pattern cannot name a journal record, a lock, the rules file or the file it links to: its literal tail after the last wildcard must not end like `.json` or `.lock`, and it must not match those names. Any other removal, move, `cd` or `git clean` is judged by the rules above: `cd build && find . -delete` is refused as the removal from the project root is. A `git clean` with force and directories or ignored files whose pathspec names the state root or a directory above it (`git clean -fdx ..`, `git clean -fdx .omc`), or a magic pathspec such as `:/`, is a whole-tree clean and is refused while effect state exists. A shell separator, a subshell, a substitution, `popd`, `bash -c`, a variable or a redirection is never part of the find shape. The body of a here-document is not a command, but its words name paths. A path below another `.omc` that is neither its state nor its rules file (a team worker's worktree, for example) names no other `.omc`. While neither exists, such a removal passes. A Bash, Monitor, PowerShell, Write, Edit, MultiEdit or NotebookEdit call that names the rules file, and a write to a journal record under the project's `.omc`, are refused in every case; the journal of another `.omc` is refused only while it holds effect state. A rules file that cannot be read or parsed denies every guarded call rather than letting it pass unchecked. `require` is `strict` or `explicit_no_blind_retry`; the latter also needs `owner_authorization_ref`.

#### `effect_commit`

Arguments: `effect_kind` (lowercase, for example `release`), `effect_id` (unique per effect) and `args` (the effect's arguments, bound to the id and the session). A repeated call with the same id and arguments returns the stored decision without calling the provider. The same id with other arguments is refused as `binding_conflict`. The binding includes the session id only when the MCP server was started with `OMC_SESSION_ID` in its environment; then a retry from another session is refused as `binding_conflict` without asking the provider. Without it the session is `null` in the binding, and a retry from any session is the same call. When the provider does not confirm a call, the record stays `outcome_unknown`: a retry asks the provider with `query` and never sends `accept` again.

An `outcome_unknown` effect is settled only by a later provider answer: a retry asks with `query`, and the journal never assigns the provider's decision itself. An effect whose provider never answers stays `outcome_unknown`; repairing that record is an owner action outside the model's tool surface, never a CLI the model can invoke.

## Sandbox Worktrees

The sandbox worktree tools snapshot the working tree and fork it into isolated detached worktrees under `.omc/sandboxes/`. The parent's tracked files are not changed. Set `OMC_ENABLE_TOOLS=sandbox` to register them. The [`sandbox_run` tools](#sandbox) have their own group, `sandbox-run`. Every git command is bounded by a 60-second timeout; a stalled checkout hook fails the call as `git_failed` and leaves no checkout behind.

#### `sandbox_snapshot`

Takes an OMC checkpoint of the working tree (tracked, modified and untracked files) and returns its snapshot id. A snapshot stays under `refs/omc/sandboxes/<registry key>/` until `sandbox_release` drops the parent's hold; the `omc checkpoint` list and rollback never see it. A submodule worktree with uncommitted changes is refused as `submodule_dirty`, and a nested Git repository that is not a declared submodule is refused as `embedded_repository`.

#### `sandbox_fork`

Arguments: `snapshot_id` (from `sandbox_snapshot`). Adds a detached worktree with the snapshot files, materializing initialized submodules, and returns the branch id and its location.

#### `sandbox_destroy`

Arguments: `branch_id` (from `sandbox_fork`). Deletes the branch worktree with its unmerged changes and releases the branch's hold on the snapshot; a repeated call is a no-op. A branch whose recorded location lies outside `.omc/sandboxes/`, is a symlink, or belongs to another repository is refused as `unsafe_branch_location` and nothing is removed. A branch that contains another live worktree of this repository is refused as `branch_has_descendants`, and a branch whose own state still holds snapshots is refused as `branch_has_snapshots`; destroy or release those first.

#### `sandbox_release`

Arguments: `snapshot_id` (from `sandbox_snapshot`). Drops the parent's hold on the snapshot. The snapshot and its retention ref are removed once no branch holds it; a repeated call is a no-op.

#### `sandbox_list`

Lists the snapshots and branches of this repository.

---

## SSH

The ssh host registry names the hosts that the ssh tools may connect to. The `ssh_exec` tool runs commands on these hosts. Registered only when `OMC_ENABLE_TOOLS` names `ssh` (see [Enabling Tool Groups](#enabling-tool-groups)).

Hosts come from two files: `ssh-hosts.json` in the OMC config root (user) and `ssh-hosts.json` in the project's OMC state root (`.omc/` in a git repository). Each file is a JSON array of entries; each entry is checked on every read. An entry has `name` (required; 1 to 64 letters, digits, `_` or `-`), `host` (required; a host name or address, not starting with `-`), `user` (optional, same form as host), `port` (optional, 1 to 65535) and `key` (optional, an absolute path to an existing file). When both files name a host, the user entry wins and the project entry is skipped with a warning. A registry file larger than 64 KiB, or one that is not a regular file, is ignored.

While the group is enabled, the server tells the client when a registry file changes, so the next tool list shows the new hosts without a restart.

### File tools

The file tools work under the root that a host has in the registry, on the host itself. They need python3 and a POSIX shell there and install nothing. They are registered only when `OMC_ENABLE_TOOLS` names `ssh-files`. A host without a root is refused with the advice to add one.

#### `ssh_read`

Reads a text file under the host root. Lines are numbered from 1. A read returns at most 50 KB; `more: use start=N` in the output gives the next window. Files over 16 MiB are refused.

```
ssh_read(host="prod", path="app/main.ts", start=1, lines=200)
```

Paths are relative to the root. A `..` or a link that leaves the root is refused with `outside_root`. The output is untrusted data.

#### `ssh_write`

Writes a whole file under the host root and creates missing directories. The new file keeps the content as sent. An existing file keeps its owner, group and mode, which needs the account to own the file or to be root: otherwise the write is refused with `permission` and nothing changes. A path with a `.git` segment (in any letter case), a path that resolves into a `.git` directory, and a path inside the metadata directory that a `.git` link or gitdir file in the root points to are refused with `git_metadata`.

```
ssh_write(host="prod", path="notes/todo.txt", content="...", expected_sha256="...")
```

With `expected_sha256` (the sha256 from the last read) the write is refused with `stale` when the file changed. The request is sent once: a failed connection is reported as `connection_failed` and is not retried.

#### `ssh_edit`

Replaces exact text in a file. `old_text` must occur once unless `replace_all` is true. The file keeps its UTF-8 byte order mark, its line ending style (CRLF or LF) and its owner, group and mode; `old_text` and `new_text` may use either. `expected_sha256` works as in `ssh_write`, and the owner rule (`permission`) and the `.git` refusal (`git_metadata`) are the same as in `ssh_write`.

#### `ssh_search`

Searches the text files under the host root with a regular expression, one line at a time. Output lines are `path:line: text`, up to about 40 KB. Git decides the file list only when the nearest `.git` at or above the root is a real directory owned by the account that runs the search: then the files that `.gitignore` lists are skipped, and nothing above that `.git` is looked at. A root the repository ignores as a whole, because it lies in an ignored directory or a rule names it, is searched as plain files: every file under it is searched. A root whose contents a rule ignores lists the names git keeps: a rule such as `*` with `!*/` and `!*.ts` keeps the `.ts` files and leaves an ignored `.env` out. When git keeps nothing in such a root but dot files, as with `/log/*` and `!/log/.keep`, the root is searched as plain files too. When git fails (a `check-ignore` or `ls-files` error, or no git on the host), the tree is walked the same way. A `.git` that is a file or a link (a submodule or a worktree) ends the search with no repository: every file under the root is searched and `.gitignore` is not applied. So is a `.git` owned by another account, and a root with no `.git` above it, where no git command runs and a bare-repository layout written into the root is read as plain files. `incomplete: true` means an entry was skipped that the search could not look at: a directory without search permission, a file that cannot be read, a loop of links, a link whose target cannot be read, a directory that git warns it cannot open, or a directory the walk cannot open; also a path that leaves the root, or a nested repository or submodule (its files are not listed by the parent repository); a link to a directory, a tracked file that is no longer on the disk, and a dangling link inside the root are not counted. Files over 16 MiB and binary files are not searched.

```
ssh_search(host="prod", pattern="TODO", glob="*.ts")
```

### Registry commands

`omc ssh` writes both registry files. `omc ssh list` reads them.

```bash
omc ssh add prod example.com --user deploy --port 2222 --key ~/.ssh/id_deploy
omc ssh add prod example.com --trust-host       # fetch the host key, show its fingerprint, ask first
omc ssh add app example.com --root /srv/app     # the file tools work under /srv/app
omc ssh add staging staging.example.com --scope project
omc ssh list
omc ssh remove prod
```

`add` refuses a name that is already in the same registry. `--root` must be an absolute path; the command resolves it on the host with `cd` and `pwd -P` and stores the canonical path. `--trust-host` adds the key to `~/.ssh/known_hosts` only after a yes; a no leaves the registry and known_hosts unchanged. `--scope` is `user` by default; `list` shows both registries.

#### `ssh_exec`

Runs one command on a registered host. The host is the registry name, never an address. ssh starts without a local shell, and host keys are checked strictly: an unknown or changed key is an error with advice.

```
ssh_exec(host="prod", command="uptime", cwd="/srv/app", timeout=60)
```

The first call to a host runs a short probe that records its system and shell. The description lists the recorded result, and a `cwd` is quoted for that shell. The remote command gets end of file on stdin. The output is capped at 32 KB and returned as untrusted data; output above 8 MB stops the command, and the part read so far is returned with a note. A non-zero exit code is a normal result that ends with `exit code: N`, including 255 from the remote command. `isError` is set for an unknown host, a timeout, or a failed connection (ssh exit 255 with an ssh diagnostic on stderr); a timeout returns the output printed before it. The ssh process is stopped at the timeout.

This tool does not stop the model from running `ssh` through the Bash tool. The registry gives the list of hosts and the usage notes, not isolation.

## Research Ledger

Claim ledger for a research run. Each claim gets evidence entries and a verdict: `accepted`, `rejected`, or `uncertain`. Registered only when the `research` group is enabled with `OMC_ENABLE_TOOLS=research`.

### Storage Path

```
.omc/research/runs/<researchSessionID>/ledger.json
```

The first write creates the file for its `researchSessionID`; no run start is needed. Each write reads and writes the file under a lock, so parallel calls keep all their entries.

### Tool

#### `research_ledger`

One tool with an `op` field:

- `claim`: adds a claim with `claim`, `confidence`, `unknowns`, `evidenceNeeded`, `counterexampleQueries`, `sourceConflictPolicy`, `dropCondition`, and `verifierChecks`. At least one `counterexampleQueries` entry is required. Returns the `claimId` (`c1`, `c2`, ...).
- `evidence`: adds an entry to the claim `claimId` with `source`, `confidence`, `verdict` (`support`, `contradict`, or `uncertain`), and an optional `note`.
- `evaluate`: gives the verdict of `claimId`, or of every claim when `claimId` is omitted, and stores it with its time.
- `status`: counts the claims by verdict.

Verdict rules: a claim without evidence is `uncertain`. A claim that only counterexamples contradict is `rejected`. A support and a contradiction together are `rejected`. A `dropCondition` that names a counterexample, a conflict, or an unresolved item rejects the claim when a matching entry exists. Otherwise an `uncertain` entry leaves the claim `uncertain`, and a claim with a supporting entry is `accepted`.

Limits: 200 claims, 2000 evidence entries, 2000 characters per text field, 20 items per list. The `evaluate` output is shown in full up to 2 KB; a longer one is replaced by a count summary and the path of the ledger file.

---

## Research Notebook

Notebook of a research run. A run is the folder `.omc/research/runs/<researchSessionID>/` with `run.json`, `notebook.ipynb` (nbformat 4) and `ledger.json` (see [Research Ledger](#research-ledger)). Registered only when the `research` group is enabled with `OMC_ENABLE_TOOLS=research`.

#### `research_start`

Starts a run with `researchSessionID`, `title` and `goal`. The optional `dataPath` is a file in the project, relative to the project root or absolute; a path outside the project is refused. A second start with the same `researchSessionID` is refused.

#### `research_exec`

Runs Python code (`code`) in the run, with an optional `timeout` in seconds (1 to 600, default 60). The code runs outside the `python_repl` sandbox: it can read files in the project and import modules. The project root is the working directory. Each run has one interpreter, so variables persist between calls of the same run. Each call adds one notebook cell: stdout is a stream output, and an exception is an error output. stderr of a successful call stays in the cell metadata. The result is capped at 16 KB.

A call past its time limit stops the interpreter, and the state of the run is lost. The next call starts a new interpreter. A reply of more than 16 MiB stops the interpreter the same way. The result of a call shows stdout, then stderr in its own section, then the error and its traceback; a long stdout is cut before the error, which keeps its place. A cell keeps at most 262144 characters each of stdout, stderr, the error message and the traceback: the first 131072 and the last 131072, with a `[truncated N characters]` marker between them. Without an interpreter (no `.venv` in the project and no Python on PATH: `python3`, or `python` on Windows) the call is refused with advice.

`research_exec` is refused while the Python sandbox is on (the `pythonSandbox` setting, or `OMC_SECURITY=strict`), and the refusal names the setting. A run then uses `python_repl` only.

`research_exec` can write files in the project. Its code runs outside the sandbox with the rights of the user, and the runner does not stop a write. The scientist role is told never to write project files; that is an instruction to the model, not a guarantee of the tool.

#### `research_complete`

Writes `report.md` in the run folder from the notebook: the title, the time, the number of cells, the `dataPath` if the run has one, the `summary` you pass, then each cell with its source and its output (output longer than 4000 characters is cut). `final=false` writes a draft, stops the interpreter and sets the run to `incomplete`; the next `research_exec` on that run makes it `active` again.

`final=true` closes the run, and is refused unless both checks pass:

- the notebook has at least `OMC_RESEARCH_MIN_RUNS` cells without an error output (default `1`; `0` turns the check off);
- every claim of the ledger has an `accepted` or `rejected` verdict. The refusal names the `claimId` of each `uncertain` claim.

A closed run refuses `research_exec` and `research_complete`.

---

## Mermaid

Renders a Mermaid diagram to plain text for the terminal. Opt-in: registered only when `mermaid` is named in `OMC_ENABLE_TOOLS`.

### Tool

#### `render_mermaid`

Renders Mermaid source with beautiful-mermaid. Takes `mermaid` (up to 20000 characters) and an optional `config` (`useAscii`, `paddingX`, `paddingY`, `boxBorderPadding`; the spacing values are 0 to 20). The renderer runs in the tool worker with a 15 second limit. The arguments are checked before the render: a diagram over the limit or a spacing value out of range returns an error. The result is capped at 16 KB; the full text is saved to `.omc/artifacts/mermaid/<hash>.txt`, and the last line of the result gives that path. The header line of the diagram must stand alone: `graph LR; A --> B` is rejected, `graph LR` followed by a newline is accepted.

---

## Shared MCP servers

`omc mcp share` runs one user-scope stdio MCP server once for every open Claude session, instead of once per session. Nothing is shared until you run it.

| Command | Effect |
|---------|--------|
| `omc mcp share <name> [--pass-env NAME...] [--yes]` | Replaces the server's entry with a bridge (`omc-mcp-shared connect <name>`) and keeps the original entry in `shared-mcp.json` in the OMC config directory (mode 0600). |
| `omc mcp unshare <name>` | Puts the original entry back in each place it came from, then stops the server's shared process with SIGTERM. |
| `omc mcp shared [--json]` | Lists the shared processes: name, `running`, `starting` or `stopped`, pid, open sessions, age of the oldest call in progress, and the log path. |
| `omc mcp shared restart <name>` | SIGTERM to the process; after 5 s, SIGKILL to its process group. The bridges start it again on their next call. |

A server from a project or a plugin, a server with a `url`, an entry that uses `${CLAUDE_PROJECT_DIR}`, a dormant registry server, and a registry server whose Claude copy has a field the registry cannot keep (such as `cwd`) are refused. `share` asks before it changes anything unless `--yes` is given. Share only a server that keeps no per-session state, such as a browser or a REPL.

Limits:

- One process serves all sessions. It runs with the definition's `cwd` and environment; from the session it gets only the basic environment variables and the names given with `--pass-env`.
- No resource subscriptions, and the server cannot send requests to a session.
- All sessions share one working directory.
- Reconnect in `/mcp` restarts only the bridge, not the shared process. Use `omc mcp shared restart <name>` to restart the process. Calls in progress then fail with error `-32001`.
- Open sessions keep the MCP server list they started with. With `OMC_MCP_LIST_RECORD=1`, `share` and `unshare` name the open sessions that keep an old list; without it they say the lists cannot be compared.
- Windows: every command refuses with `Shared MCP servers are not available on Windows.`, because shared servers need Unix sockets.

## Repository Map

Set `OMC_REPO_MAP=1` to register the `repo_map` tool on the standalone MCP server and the in-process server when the server starts. It is off by default. The tool prints the definitions of a folder (file, line, signature) ranked by how often other files use them, cut to a token budget (`budget_tokens`, default 1024, maximum 4096). Focus files and recently changed git files rank first. At most 1,000 source files are read. When a folder has more, the header says `Capped at 1000 source files: N of M read (per language counts)`: the cap is spread round-robin across the languages, each language in path order, with focus and recently changed files taken first. Parsing needs the native `@ast-grep/napi` runtime; without it the tool returns the install hint instead of an error. `OMC_DISABLE_TOOLS=repo-map` hides the tool.

---

## Telegram

Opt-in group `telegram`. It uses the Telegram notification settings (`OMC_TELEGRAM_BOT_TOKEN`, `OMC_TELEGRAM_CHAT_ID`, or the telegram block of the notification config). The tool is registered when the group is enabled; a call then fails with an error if Telegram is not configured.

### Tool

#### `telegram_send_file`

Sends a project file to the Telegram chat, without compression. By default it goes as a document. The optional `kind` names another upload: `file` (the default, a document), `auto` (a photo for a PNG or JPEG, otherwise a document), `image` (a PNG or JPEG, sent as a photo), `video` (an MP4, sent as a video) or `voice` (an Ogg file, sent as a voice note). The bytes must match the kind, or the call is refused and nothing is sent. The path must lie inside the project; files under `.git`, `.omc` and `.claude`, `.env*` files, `*.pem` and `id_rsa*` are refused. Other secret files, such as `.npmrc`, `.netrc`, `*.key`, `*.p12` or `terraform.tfstate`, are not refused. Files over 50 MiB are refused. The bot token never appears in the result.

## SQLite

Read-only access to SQLite database files. Registered only when the `sqlite` group is enabled; see [Enabling Tool Groups](#enabling-tool-groups).

### Tools

#### `sqlite_read`

Reads a database file without writing to it. With only `path` it lists the tables with their row counts. With `table` it returns the schema and the rows, filtered by `where`, sorted by `order` (`column` or `column:desc`), and paged by `limit` (1-500, default 20) and `offset`. With `key` it returns one row by primary key, or by ROWID when the table has no primary key. With `query` it runs one `SELECT`; a final semicolon is allowed, and comments, other statements and bound parameters are refused.

```
sqlite_read(path="data/app.db", table="users", where="id > 1", order="id:desc", limit=5)
sqlite_read(path="data/app.db", query="SELECT name FROM users")
```

The file must start with the SQLite header. The engine is `node:sqlite` when the Node version has it (22.13 and later), otherwise `better-sqlite3`; if neither loads, the result says to run `npm rebuild better-sqlite3`. The query runs in a child process with a 10-second limit: a query past the limit returns a timed-out error and the process is killed, so a query that never ends stops. The result is capped at 16 KB and framed as untrusted data. With `security.restrictToolPaths` on, the path must lie inside the project.

## GitHub

Opt-in group `github`, see [Enabling Tool Groups](#enabling-tool-groups). It reads GitHub issues, pull requests and pull request diffs through the `gh` CLI, keeps the views for a while, and writes to GitHub as a named identity.

### Tools

#### `github_view`

Reads an issue (`kind: "issue"`), a pull request (`kind: "pr"`) or the diff of a pull request (`kind: "pr-diff"`). `repo` is `owner/name` or `host/owner/name`; without it, the repository is the one of the working directory. With the caller's login, gh picks it as its own default (`gh repo set-default`) sets it, with its host. Under a `githubIdentity` profile, the `origin` remote of the directory names it, so in a fork the fork is read. An `origin` with userinfo (`bot@` or `token@`) is read without that userinfo. With `comments: true`, an issue or a pull request also brings its comments, and a pull request its inline review comments (set `inlineComments: false` to skip the inline review comment fetch when they are read separately). `refresh: true` skips the stored view.

The first line of the result says whether the view was fetched now (`Fetched live`), read from memory (`Cached: <age>`), or read from memory and refreshed in the background (`refreshing in background`). The rest is GitHub text, framed as untrusted data, and is cut to 40 KB.

Views are stored as files with mode `0600` in `github-cache/` under `CLAUDE_PLUGIN_DATA`, or under the OMC state directory outside a plugin. The key includes a hash of the target host's gh credentials (the applicable `GH_TOKEN`/`GITHUB_TOKEN` or enterprise variants, the active gh token for that host when no token variable is set, and the gh `hosts.yml`), so a view read with one account is not returned for another. Without a credential source, or when the active token cannot be read, nothing is stored.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_GITHUB_CACHE_SOFT_TTL_SEC` | `300` | Seconds a stored view is returned without a refresh. An older view is returned and refreshed in the background. Also used for `gitlab_view`. |
| `OMC_GITHUB_CACHE_HARD_TTL_SEC` | `604800` | Seconds after which a stored view is not used any more; the next read fetches it again, and the sweep removes it (at most once an hour). Also used for `gitlab_view`. |
| `OMC_GITHUB_BOT_TOKEN` | unset | Token of a `pat` profile. Read from the environment, or from the secrets helper when `OMC_SECRETS_HELPER=1`. Never printed. |
| `OMC_GITHUB_APP_PRIVATE_KEY` | unset | PEM private key of an `app-installation` profile's GitHub App. Same sources as the bot token. Never printed. |

### Identity

By default the github tools run `gh` with the caller's login. Name an identity in the `githubIdentity` key of `.omc-config.json` and they run as that profile instead. The profile has a private gh configuration directory, `<config dir>/.omc/gh/<profileId>`, so the caller's `gh auth` is not read or changed.

```json
{ "githubIdentity": { "profileId": "bot", "kind": "pat", "gitAuthor": { "name": "OMC Bot", "email": "bot@example.com" } } }
```

| `kind` | Credential | Writes |
|--------|------------|--------|
| `pat` | Token in `OMC_GITHUB_BOT_TOKEN` | yes |
| `oauth` | `gh auth login` into the profile directory, for github.com only | yes |
| `app-installation` | GitHub App private key in `OMC_GITHUB_APP_PRIVATE_KEY`, `appId`, `installationId`, `permissions`, optional `apiBaseUrl` | no, reads only |

A profile reads only its own host. `pat` and `oauth` read github.com, and a `repo` on another host is refused before any token is read; `app-installation` reads the host of its `apiBaseUrl`. Under a profile gh runs with `GH_HOST` set to that host, whatever the caller's environment sets.

An `app-installation` read mints an installation token that names only the repository being read and the configured `permissions`. The reply is refused (`installation-mismatch`, `permissions-mismatch`) unless it names exactly that repository (letter case aside) and grants no more than was asked, GitHub's own `metadata: read` aside. The token is minted for each fetch and never stored; a stored view is read without one. `apiBaseUrl` defaults to `https://api.github.com`. `apiBaseUrl` must be `https`, because gh does not read over `http`: a profile with another scheme does not load. For a GitHub Enterprise host, gh runs with `GH_HOST` set to the host and port of `apiBaseUrl`, and the token in `GH_ENTERPRISE_TOKEN`; `GH_TOKEN` serves github.com and *.ghe.com.

Without a profile, `github_publish` refuses to write, so nothing is written as the caller's own login.

#### `github_publish`

Opt-in group `github-write`: registered only when `OMC_ENABLE_TOOLS` names `github-write`, so enabling the `github` group for reads does not enable writes. Writes as the profile on the repository of the session's working directory, read from its `origin` remote. The input has no repository field. `action` is one of `create_issue`, `create_comment`, `add_assignee`, `edit`, `ready`, `merge`, `close`, `request_review` and `inspect_pr`; each takes the fields of its own kind, and an unknown field is an error. `merge` takes `expectedHeadCommit` and writes only when the pull request head is that commit (`head-moved` otherwise), and gh is told to match the head too. `add_assignee` checks the head the same way, as a best-effort check: a push between the check and the write is not caught. `edit`, `ready`, `close` and `request_review` on a pull request have no head check. `merge` takes `method`: `merge`, `squash` or `rebase`. An `app-installation` profile is refused with `app-read-only`.

#### `github_identity_status`

Shows the profile, its kind, its gh configuration directory and the repository of the working directory. It shows whether the bot token is set, never its value.

---

## Document

Group `document` is on by default; `OMC_DISABLE_TOOLS=document` turns it off. The binary formats doc, xls and ppt are read only with `OMC_ENABLE_LEGACY_OFFICE=1`.

### Tool

#### `document_read`

Reads the text of a docx, xlsx, pptx, odt, ods, odp, epub or rtf file without unpacking it to disk. A doc, xls or ppt file needs LibreOffice: `soffice` on PATH converts it to docx, xlsx or pptx first, in a temporary directory that is then removed. A file is read from its zip package: each part is checked against the archive limits, and a part that declares more than 16 MB is refused before it is read. A paragraph whose style is a built-in heading (`heading 1` to `heading 6`, under its style id in `word/styles.xml`, so `berschrift1` or `Nagwek1` work too) becomes `#` to `######`; a style with an outline level is read from its level. Tables become Markdown tables. A tab or a positional tab becomes a tab, a carriage return or a line break becomes a line break, and a non-breaking hyphen becomes a hyphen; in a table cell a line break or a tab becomes a space, and a `|` is escaped. Of an `AlternateContent` block the first Choice is read, and its Fallback only when there is no Choice (at the top level of the body a Choice is read even when it has no text, so its Fallback is not); the text of an `AlternateContent` block inside a paragraph takes the first Choice that has text, and the Fallback when no Choice has text. A `customXml` block is read like its content. The source of a tracked move (`moveFrom`) and a deleted run (`del`) are not read, so a moved text appears once and a deletion adds no hyphen, tab or break. Each sheet of a workbook or spreadsheet is a table under its name, and each slide is a section with its text and its notes. In a workbook a styled cell with no value takes no column; a value far to the right widens its table, and a table whose header is over 64 KB is not shown. A number whose cell style shows a date or a time is written as `2026-12-23` for a date, with the time `07:54:00` after a space when the style shows a time, and as `07:54:00` for a time alone; for the CJK formats 34, 35, 55 and 56, which are read by value, the time is shown only when the value is at least one second into its day; an elapsed time such as `[h]:mm:ss` is not wrapped at 24 hours. Ruby annotations of an odt are left out. An epub is read chapter by chapter in spine order. An rtf file is decoded with the code page named by `\ansicpg`, Windows-1250 when it names none. The text is read in pages: `offset` is the first unit and `limit` the most units, where a unit is a paragraph, a table row, a slide or a chapter. A page holds at most 40 KB, and when more units follow, the output names `next_offset`. The parts of one document hold at most 2,000,000 elements in all, counted as they are parsed, and its text at most 64 MB in all its units; a document over either limit is refused as too large. The whole document is parsed before the first page is cut, so each page is subject to the same limits. A file over 50 MB is refused before it is opened, and a read that runs longer than three minutes is stopped.

```
document_read(path="reports/q4.docx")
```

---

`document_read` refuses a file that a Read deny or ask rule of the Claude Code settings may cover, and names the rule. The rules it reads are those of the project settings (the session directory and its parents, and CLAUDE_PROJECT_DIR), `settings.local.json`, the user settings and the managed settings. Rules given with `--disallowedTools` or `--settings` are not read, so they do not refuse a file. A rule `*.ext`, such as `Read(**/*.pem)`, covers only a file or a directory whose name ends with `.ext`; any other pattern is judged by its text, and a pattern that cannot be judged refuses. A rule on a link does not cover the file the link points to, because the reader opens the file by its own path; whether the host Read tool follows the link is not checked. An organization policy on the host refuses every file, because its Read rules are not read here.

## Artifacts

Publishes a folder of files to a public URL through a provider. Opt-in group `artifact`: register it with `OMC_ENABLE_TOOLS=artifact`. Every artifact is public: anyone with the link can open it, so `artifact_publish` needs `confirm_public: true`.

A publish refuses, before anything is sent: a `.env*`, `*.pem` or `id_rsa*` file, a UTF-8 text file in which a private key block or a credential-shaped token is found (a file in another encoding, such as UTF-16, or a binary file is published without this check), a symbolic link, a file over 25 MiB, a folder over 100 MiB, a `dir` that is a Markdown file, and any capability the provider does not host. The list of refusals is not exhaustive: review a folder before you publish it. A publish that fails midway can leave objects or a project behind that no receipt lists, and `artifact_delete` cannot remove them. A retry with the same ID adopts the Vercel project or Cloudflare resource that the earlier attempt created, and rewrites the S3 objects under the same keys. Each artifact gets a receipt in `.omc/artifacts/<id>.json` that pins its provider and destination; an update or delete against another destination is refused.

### Providers

A provider is registered only when its settings are in the environment. The `provider` argument names one of the registered providers.

**S3** (`provider="s3"`, static files only; also S3-compatible stores such as R2 and MinIO). Set `OMC_ARTIFACT_S3_BUCKET` and `OMC_ARTIFACT_S3_PUBLIC_BASE_URL`, the URL readers open the bucket at. Optional: `OMC_ARTIFACT_S3_ENDPOINT` (default `https://s3.<region>.amazonaws.com`; the path-style API origin), `OMC_ARTIFACT_S3_PREFIX` (folder for all artifacts), `OMC_ARTIFACT_S3_REGION` (default `AWS_REGION`, `AWS_DEFAULT_REGION` or `us-east-1`). Keys come from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`, or from the static keys of the `AWS_PROFILE` profile (default `default`) in `AWS_SHARED_CREDENTIALS_FILE` (default `~/.aws/credentials`). The keys need `s3:PutObject` and `s3:DeleteObject` on the prefix. Links are `<publicBaseUrl>/<prefix>/<id>/<file>`. An invalid value, such as a bucket with a slash or a public URL without `https://`, is reported by the artifact tools and does not stop the server. Single-page apps and server code are refused.

**Vercel** (`provider="vercel"`, static sites and single-page apps). Set `VERCEL_TOKEN`, a [Vercel access token](https://vercel.com/account/settings/tokens). Optional: `VERCEL_TEAM_ID` (the team the projects belong to) and `OMC_ARTIFACT_VERCEL_API` (default `https://api.vercel.com`). Each artifact is one project named `omc-<id>`, served at its production domain `<project>.vercel.app`, which stays the same across updates. `server` runs as one Node.js function that receives every path that matches no static file. Each `blob` binding is a private Vercel Blob store connected with OIDC, and its variable `<NAME>_STORE_ID` names the store. Each cron calls its `path` on schedule; the path answers 401 without the project's `CRON_SECRET`, which the publish sets once. `sqlite` and `kv` bindings are refused: Vercel functions have no persistent disk. Delete removes the project and keeps the Blob stores.

**Cloudflare** (`provider="cloudflare"`, static sites and single-page apps). Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`; the token needs Workers Scripts edit permission and the account needs a `workers.dev` subdomain. Optional: `OMC_ARTIFACT_CF_API` (default `https://api.cloudflare.com/client/v4`). Each artifact is one Worker named `omc-<id>` at `https://omc-<id>.<subdomain>.workers.dev`. Only the files the account does not hold yet are sent. Server code, bindings and crons are published as described under [artifact.json](#artifactjson). Secrets are set with `wrangler secret put` and survive updates. Delete removes the Worker only; its D1 databases, KV namespaces and R2 buckets stay in the account.

### artifact.json

An optional `artifact.json` at the top of the folder says what a publish deploys. Unknown keys are refused.

- `assets`: the folder served as the public files, relative to the published folder.
- `spa`: `true` serves `index.html` for paths that match no file.
- `server`: one ES module with the server code. It is never public as a file.
- `bindings`: `[{ "name": "DB", "kind": "sqlite" | "kv" | "blob", "migrations": ["migrations"] }]`. `migrations` names folders of `.sql` files, applied in name order before the new server is uploaded (Cloudflare D1 only).
- `crons`: `[{ "schedule": "0 * * * *", "path": "/tasks" }]`. A cron needs a server file. `path` is optional.

The provider must host every capability the manifest uses. A publish that needs one it lacks is refused before anything is sent.

### Tools

#### `artifact_publish`

Publishes the folder `dir` with `provider`. Reuse `id` to update an artifact; without it, an ID is made from the folder name.

```
artifact_publish(dir="site", provider="s3", id="demo", confirm_public=true)
```

#### `artifact_list`

Lists the artifacts published from this project.

```
artifact_list()
```

#### `artifact_delete`

Deletes the objects that an artifact's receipt lists, then the receipt. Data the provider keeps apart from the publish stays.

```
artifact_delete(id="demo")
```

---

## Conflict

Git merge conflicts in a file. Registered only when `OMC_ENABLE_TOOLS` names `conflict`.

### Tools

#### `conflict_list`

Lists the conflict blocks of a file, numbered from 1 in file order on each call. Each line gives the block number, its line range (from the `<<<<<<<` line to the `>>>>>>>` line), the number of lines in the `ours`, `base` and `theirs` sides (`base=none` for a 2-way block), and an 8-character hash of the block. Scans the first 10 MB of the file.

```
conflict_list(path="src/app.ts")
```

#### `conflict_resolve`

Replaces one block, markers included, with one side (`take`: `ours`, `theirs`, `base` or `both`) or with `content`. Give the block number and the hash from `conflict_list`; when the block no longer has that hash, the call is refused and `conflict_list` has to run again. In `content`, a line that is exactly `@ours`, `@theirs`, `@base` or `@both` is replaced by that side. `base` works only on a 3-way block. The reply counts the conflicts left. Keeps CRLF line endings and the file mode. A symbolic link stays a link, and its target gets the new text. The path must be inside the project. The file must be valid UTF-8 and writable: a file that is not is refused and left as it is. The rewrite replaces the file's inode, so hard links keep the old text and the owner and extended attributes are not kept.

```
conflict_resolve(path="src/app.ts", block=1, hash="3f9a1c2e", take="ours")
conflict_resolve(path="src/app.ts", block=2, hash="b04d7e11", content="@ours\n@theirs")
```

## jq

Jq with the program built in: no jq binary is needed. Registered only when `OMC_ENABLE_TOOLS` names `jq`. The filter runs in a tool worker under a time limit, so a filter that does not end is stopped.

### Tool

#### `jq_query`

Runs a jq filter on JSON text (`input`) or on a JSON file inside the project (`file`, at most 10 MB). `raw`, `compact`, and `slurp` set the jq options `-r`, `-c`, and `-s`; `args` and `argjson` set named variables (`--arg`, `--argjson`). `timeoutMs` sets the time limit (default 5000). The output is capped at 64 KB. A jq error comes back as an error result with jq's message.

```
jq_query(filter=".a | map(. * 2)", input='{"a":[1,2,3]}', compact=true)
jq_query(filter=".name", input='{"name":"x"}', raw=true)
jq_query(filter="$n", argjson={"n": 7}, input="null")
```

For a jq pipeline in Bash, use `omc jq` (see [REFERENCE.md](REFERENCE.md#omc-jq)).

---
## Meetings

### Tool

The `meetings` tool is in the `meetings` opt-in group. It is registered only with `OMC_ENABLE_TOOLS` naming `meetings` and `OMC_MEETINGS=1`. Its actions add a spoken line to a meeting transcript, report the line count and whether the meeting ended, stop the meeting, and return the notes so far.

#### `meetings`

Actions: `add` (speaker, text), `status`, `stop`, `notes`. The meeting id is letters, digits, `-` or `_`. Recording runs in `omc meet transcript start <id>`, which writes the notes every five minutes until `omc meet transcript stop <id>`.

## IP Lookup

Opt-in group `geoip` (see [Enabling Tool Groups](#enabling-tool-groups)). The tool reads a local DB-IP City Lite database; a lookup sends no address to a lookup service.

### Tool

#### `ip_lookup`

Looks up up to 200 IP addresses. For each address it returns `found` with `city`, `region`, `country` and `countryCode` when the database has them, `not-found` (with `reason: "private"` for private, loopback, link-local, shared, multicast and reserved addresses), or `error` for a value that is not an IP address. Every answer carries the `attribution` text and link of the database.

```
ip_lookup(ips=["203.0.113.7", "198.51.100.1"])
```

### Database

With `OMC_GEOIP_DB` set, the tool reads that MMDB file as it is: it is never downloaded or refreshed. Without it, the first lookup downloads the monthly DB-IP City Lite release to the `geoip` directory of the OMC config root. The URL template in `OMC_GEOIP_DB_URL` is tried for the current UTC month, then the previous one. A copy older than 30 days is refreshed on a lookup; when the refresh fails, the cached copy keeps answering. A download that is not an MMDB file is rejected and the cached copy stays. The database reader is released a minute after the last lookup and reopened on the next one. A lookup returns `isError` with `unavailable` when no database can be used.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_GEOIP_DB` | (unset) | Path to an MMDB database you provide. Used as it is: no download, no refresh. |
| `OMC_GEOIP_DB_URL` | `https://download.db-ip.com/free/dbip-city-lite-{yyyy}-{mm}.mmdb.gz` | Download URL template; `{yyyy}` and `{mm}` are the UTC year and month. Gzip and plain files are both accepted. |
| `OMC_GEOIP_DOWNLOAD` | (unset) | Set to `0` to turn downloads off. |
| `OMC_GEOIP_ATTRIBUTION_TEXT` | `IP Geolocation by DB-IP` | Attribution text returned with every answer. |
| `OMC_GEOIP_ATTRIBUTION_URL` | `https://db-ip.com` | Attribution link returned with every answer. |

The DB-IP City Lite data is licensed under CC BY 4.0. Keep the attribution when you show results.

#### Alternative database: IP2Location LITE DB11

The IP2Location LITE DB11 database is a city-level MMDB file that covers IPv4 and IPv6 and uses the same field names as other MaxMind-format city databases. It is published as a ZIP archive, and `OMC_GEOIP_DB` must name an uncompressed MMDB file, so download and extract it first, then point `OMC_GEOIP_DB` at the extracted file:

```bash
curl -LO https://download.ip2location.com/lite/ip2location/db11/IP2LOCATION-LITE-DB11.MMDB.ZIP
unzip IP2LOCATION-LITE-DB11.MMDB.ZIP
export OMC_GEOIP_DB="$PWD/IP2LOCATION-LITE-DB11.MMDB"
export OMC_GEOIP_ATTRIBUTION_TEXT="oh-my-claudecode uses the IP2Location LITE database for IP geolocation"
export OMC_GEOIP_ATTRIBUTION_URL="https://www.ip2location.com"
```

The download needs no account. Registering at https://www.ip2location.com/register?id=lite is recommended but optional. Do not set `OMC_GEOIP_DB_URL` to the ZIP URL, because the download is rejected as not an MMDB file. A file set with `OMC_GEOIP_DB` is never refreshed, so download it again when you want a newer release. IP2Location LITE DB11 is updated on the 1st and 15th of each month.

The IP2Location LITE data is licensed under CC BY-SA 4.0. Keep the attribution when you show results.

## X

Reads an X (Twitter) page through the hosted `x_search` tool of xAI. It is registered only when the `x` group is named in `OMC_ENABLE_TOOLS` (see [Enabling Tool Groups](#enabling-tool-groups)). It needs an xAI API key: without one, each call returns an error that names `OMC_X_API_KEY`. The tool sends the URL to xAI, so it is refused under `OMC_SECURITY=strict` and whenever `disableExternalLLM` is set.

### Tool

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_X_API_KEY` | none | xAI API key, sent as `Authorization: Bearer`. `XAI_API_KEY` is used when this is not set. Masked in error text. |
| `OMC_X_MODEL` | `grok-4.5` | Model of the `x_search` call. |
| `OMC_X_BASE_URL` | `https://api.x.ai/v1` | Base URL of the API. `https://` for any host; `http://` only for `localhost`, `127.0.0.1` or `::1`. |

Runs one named task on a cheaper model of the profile. The worker reads the project files itself, so their text does not enter the agent context. The answer comes back as untrusted output; its last line is the cost of the call (`worker: in N / out M tokens`). Each call the model answered adds one line to `<stateDir>/offload/ledger.jsonl`, also when the answer stops at the output limit (`max_tokens`), when the model refuses it, or when a `generate` answer is empty. A call refused before it reaches the provider (a path, a target or a role check), or one that fails at the provider, adds no line, so its cost is not recorded there.

#### `x_read`

Reads a post with its thread and replies (`https://x.com/<handle>/status/<id>`), a profile (`https://x.com/<handle>`, with `/with_replies` or `/media`), a search (`https://x.com/search?q=term`, with `f=live` for the latest posts, `f=user` for accounts and `f=media` for media), or a hashtag (`https://x.com/hashtag/<tag>`). The URL must be on `x.com`, `twitter.com` or their `www.` and `mobile.` hosts. The first line of the result names the model and the number of posts and profiles fetched. The answer is returned as untrusted text, cut to 24 KB.

A reply larger than 4 MiB is an error. The request times out after 60 seconds.

`x_search` is registered with the same group, and only while `OMC_X_API_KEY` or `XAI_API_KEY` is set. It searches X posts through the same xAI client. Its arguments are `query`; `allowed_x_handles` or `excluded_x_handles`, at most 10 handles each and not together, with a leading `@` stripped; `from_date` and `to_date` as `YYYY-MM-DD`, where `from_date` is not later than today in UTC and not later than `to_date`; and `enable_image_understanding` and `enable_video_understanding`. A bad argument is an error and makes no request. The result is untrusted JSON with `answer`, `citations`, `inline_citations`, and `degraded` with `degraded_reason`. `degraded` is true when a handle or date filter was set and no citation came back, so the answer may not come from the X index. The answer is cut to 8 KB, and the request times out after 180 seconds.

---

## Offload Task

Registered only when `OMC_ENABLE_TOOLS` names `offload`. The tasks are the `offload.tasks` table of the provider profile (see `docs/PROVIDER-WORKERS.md`).

### Tool

#### `offload_task`

Runs one named task on a cheaper model of the profile. The worker reads the project files itself, so their text does not enter the agent context. The answer comes back as untrusted output; its last line is the cost of the call (`worker: in N / out M tokens`). Each call the model answered adds one line to `<stateDir>/offload/ledger.jsonl`, also when the answer stops at the output limit (`max_tokens`), when the model refuses it, or when a `generate` answer is empty. A call refused before it reaches the provider (a path, a target or a role check), or one that fails at the provider, adds no line, so its cost is not recorded there.

- `summarize`: files and a question.
- `digest`: a file with command output and a question. Names, numbers, paths and error lines are kept as written. The tool runs no shell command; the agent writes the output to a file with its own shell tool.
- `generate`: a template in `files`, a specification in `text`, and the file to write in `target`. The file is written atomically; the answer is `wrote <target> (<n> lines)`.

Paths must lie inside the project root. Components `.git`, `.claude` and `.omc`, and key files (`.env*`, `*.pem`, `id_rsa*`), are refused. Files such as `credentials.json`, `.npmrc` and `*.key` are not refused.

A call with a `target` is judged by the OMC write guards like a `Write` of that file (freeze, planner and plan phase write guards, generated-file guard, TDD guard, file locks; see `docs/HOOKS.md`).

The files go to the provider of the profile. Before that, secrets in them are replaced by `[REDACTED]`, and the rules depend on the file name. In a code file (`.js`, `.ts`, `.py`, `.sh`, `.vue`, `.ps1`, `.md` and similar) the masked parts are private key blocks, common token and API key formats, an `Authorization: Bearer` header whose value has 20 or more token characters (`A-Za-z0-9._~+/=-`), a quoted value after `password`, `secret` or an API key name, and a `NAME=value` line whose value looks like a credential (token characters with a digit). An unquoted `password: value` in code is sent as it is, and so is the prose `bearer authentication`. Any other file (`.env*`, `.npmrc`, `.yml`, `.yaml`, `.ini`, `.properties`, `.toml`, `.cfg`, `.conf`, or a name that is unknown or has no extension) has the whole value masked on a line whose key contains `password`, `passwd`, `secret`, `token`, `_auth`, `api_key` or `apikey`, or ends with `key`, or has `KEY` as a word of its name (`PRIVATE_KEY_B64`, `R2_ACCESS_KEY_ID`; any case), whatever the value looks like. The `Authorization: Bearer` rule applies to these files too, with a quote or a `]` allowed around the name and the value, so `Bearer ${TOKEN}` and `Bearer <token>` stay. Values under other keys are sent as they are, and a multi-line YAML value is masked on its first line only. `generate` refuses a file where a mask applied, so that the marker is not written into a target. The `Read` deny rules of Claude Code do not apply to this tool.

```
offload_task(task="sum", text="What does the build script do?", files=["scripts/build.sh"])
```

---
## GitLab

Opt-in group `gitlab`, see [Enabling Tool Groups](#enabling-tool-groups). It reads and changes GitLab through the `glab` CLI, which must be installed and logged in (`glab auth status`). Without `glab`, the tools answer an error.

### Tools

#### `gitlab_view`

Reads GitLab. `op` selects the operation:

| `op` | Reads | Needs |
|------|-------|-------|
| `mr` | a merge request | `iid` |
| `mr_diff` | the diff of a merge request | `iid` |
| `mr_discussions` | the discussions of a merge request; system notes only with `include_system: true` | `iid` |
| `issue` | an issue | `iid` |
| `repo` | the project | |
| `file` | a file at `ref` (default `HEAD`) | `path` |
| `pipeline_list` | the newest pipelines of the project | |
| `pipeline_view` | a pipeline with its jobs and trigger (bridge) jobs; every job is listed, whatever its `allow_failure`. Each job line gives its `job_id`, for `job_log`. A trigger job line gives the `pipeline_id`, the numeric `project` id and the `host` of the downstream pipeline it started, or says there is none. The `project` id and the `pipeline_id` are meaningful only on that host. To read that pipeline, the next read is `pipeline_view` with that `pipeline_id`, that `project` id as `project` and that `host` as `host` | `pipeline_id`, or `iid` for the newest pipeline of the merge request |
| `pipeline_watch` | waits for that pipeline; `done:false` when it still runs after `timeout_s` (5 to 1800, default 100) | `pipeline_id`, or `iid` |
| `job_log` | the end of a job trace, at most 24 KB; the whole redacted trace is kept in `.omc/artifacts/gitlab/` with mode `0600` | `job_id` |
| `search_mrs`, `search_issues`, `search_code`, `search_commits` | a search in the project | `query` |
| `search_projects` | a search in all projects | `query` |

`project` is `group/project` (nested groups allowed) or the numeric id of the project, as GitLab's API takes it (`projects/42`); without it, the origin remote of the working directory is used. `gitlab_write` takes only the `group/project` path. `host` names another GitLab host. The host is fixed once per call, in this order: `host`; the host of the origin remote, when the project is taken from it (no `project` given, and not a search over all projects, which takes no project); the environment (`GITLAB_HOST` and its siblings); the origin remote of the working directory, when its host says GitLab (its user, port and path do not count) or is one under `hosts:` in glab's `config.yml`; the top-level `host:` of glab's `config.yml`. When none of these gives a host and the environment, the config, or an origin on a host that no forge claims names a host other than gitlab.com, the call is refused and asks for `host` or `GITLAB_HOST`. gitlab.com is used only when nothing names another server; an origin on github.com, bitbucket.org or another known forge names no GitLab host. Every request is sent to that host.

`mr`, `mr_diff` and `issue` are kept in the view memory like `github_view`, with the same `OMC_GITHUB_CACHE_*` variables; `refresh: true` skips the stored view. A project given by its numeric id is not kept in the view memory: it is read live on every call, because its views sit under the id and `gitlab_write` drops the views of a project by its path, so a stored one would stay stale. The first line of a stored view says how fresh it is. The rest is GitLab text, framed as untrusted data and cut to 40 KB.

Lists are read page by page, up to 2000 entries; a list cut at that limit says so in its answer. `mr_diff` names the files GitLab leaves out (too large or collapsed) and says when GitLab's diff limits were reached.

When `GITLAB_TOKEN`, `GITLAB_ACCESS_TOKEN` or `OAUTH_TOKEN` is set, requests go only to the hosts of `GITLAB_HOST`, `GITLAB_URI`, `GITLAB_URL` and `GL_HOST`, to the hosts under `hosts:` in glab's `config.yml`, and to the host of the origin remote when that remote is GitLab, and to gitlab.com only when none of these, nor an origin on a host that no forge claims, names another host. Any other host is refused before glab runs, including the host of an origin on another forge.

#### `gitlab_write`

Changes GitLab, or a worktree of a merge request. `op` selects the operation:

| `op` | Does | Needs |
|------|------|-------|
| `mr_create` | creates a merge request with `glab mr create --push=false --yes`; `body` is then set as its description through the API; if that fails, the error gives the URL and the number of the merge request, to finish it with `mr_update` | `title` |
| `mr_update` | updates the title, target branch or draft state with `glab mr update`; `body` becomes the description through the API; a call with neither a field nor `body` is refused | `iid` |
| `mr_note` | a reply to a discussion (`discussion_id`, at least 8 characters of its id), a comment on a diff line (`path` with `line` or `old_line`), or a general note; `internal: true` only for a general note: with `discussion_id` it is refused before anything is sent, because GitLab would publish the reply | `iid`, `body` |
| `mr_discussion_resolve` | resolves the discussion, or reopens it with `resolved: false` | `iid`, `discussion_id` |
| `job_retry` | retries a job | `job_id` |
| `ci_lint` | lints the CI configuration in `body` | `body` |
| `mr_checkout` | makes a git worktree of the merge request under `.omc/state/gitlab-worktrees/<host>/<project>/<iid>`. An existing worktree is fetched and moved to the head of the merge request by fast forward when that is possible; otherwise it is left as it is and the answer says so. A branch of the source name is created only for a source branch of the same project; a fork's branch is checked out detached. The head is fetched into `refs/omc/mr/<iid>` and that commit is used, never `FETCH_HEAD` | `iid` |
| `mr_push` | pushes HEAD of that worktree to the source branch, only when origin's push remote is the source project of the merge request on the same host; never forced | `iid` |

Text (`body`) goes to glab or to the API on stdin, never into an argument list. The git calls of `mr_checkout` and `mr_push` use `GIT_SSH_COMMAND` when it is set, else `core.sshCommand`, with `-o BatchMode=yes` added, and never wait for a terminal prompt. The worktree add, merge and push calls run with `core.hooksPath=/dev/null` only when the repository's `core.hooksPath` is a relative path, since that path names a directory of each worktree and so can hold the hooks of the merge request's commits. An absolute or unset `core.hooksPath` keeps the user's own hooks (for example a `pre-push` in `.git/hooks`, or a `git lfs` or secret scanner hook), and they run. The result is framed as untrusted data; a failure is framed too, and cut to 2 KB.

---

## Code Index

Search and structure of the project code, answered from an index at `<omcRoot>/state/code-index/index.sqlite`. Opt-in group `code`: `OMC_ENABLE_TOOLS=code` registers the nine `code_*` tools. Before each answer the index is refreshed: a file whose mtime or size changed is parsed again in a child process of the tool worker, in batches of 50 files; each batch ends its process, because the native parser keeps the memory of the files it parsed. A batch whose child ends without a reply (a crash of the parser) or runs past 30 s is split until a file is alone. That file gets a second attempt with the full 30 s; only a second failure leaves it out of the index, and the refresh lists it as skipped. After a time limit, the halves of a batch get shares of it, at least 5 s each. Before the first file of an extension is left out, the child must parse a fixed fragment of that extension; a child that cannot, cannot start, or replies with an error ends the refresh with that error, and nothing is left out. A skipped file stays skipped until its content changes: its mtime or size must change and its SHA-256 must differ from the one recorded when it was skipped. While files are skipped, each `code_*` answer starts with one line that says how many were skipped, because the parser crashed on them or ran past its time limit, and names up to five of them. Refreshes of one repository run one after another; each lists the files when it starts. The files are those git lists (tracked and untracked, not ignored), up to 1 MB each; binary files are skipped. Definitions come from the symbol rules of `src/lib/symbol-extract.ts`; any other text file is cut into 40-line windows. Each result has an `epistemic` field: `name-match` when a definition name matches the request or the symbol, `text` when only text does. Call edges match identifiers by name, so `ambiguous: true` means several definitions share the name. Answers are JSON capped to 24 KB and marked as untrusted data. The index is a cache: an update of OMC that changes its layout empties it and builds it again. OMC versions before the numbered layout cannot read the new index: a session that still runs one gets an error from the `code_*` tools until it is restarted, and after going back to one, delete `index.sqlite`.

Definitions, call edges and prompt pointers need the `@ast-grep/napi` package installed where the plugin runs, as for the AST Grep tools. Without it the index keeps text windows only, and the code tools find no definitions.

### Tools

#### `code_search`

Finds definitions and text by the words of a request (`query`, `limit` 1 to 50, `path` prefix). `mode`: `lexical` (default), `semantic` (meaning; needs `OMC_SEMANTIC_INDEX=1` and the embedding settings of `semantic_search`, with results of cosine score 0.4 or more, at most 50), or `hybrid` (both lists fused by reciprocal rank fusion; with the semantic index off it returns the lexical results and a notice). A semantic hit is reported as the definition that covers it.

#### `code_enclosing`

The innermost definition that contains `file` and `line`, or the text window around that line when the file has no symbol rules.

#### `code_callers`

Definitions and files that refer to `symbol`, with `documented_in`: the Markdown sections that write the name in backticks, with the heading above each mention.

#### `code_callees`

Definitions that the body of `symbol` refers to by name.

#### `code_impact`

What a change to `symbol` reaches within `depth` steps (1 to 5, default 2): the callers, the files that refer to them, and `documented_in`.

#### `code_tests_for`

Test files that refer to `symbol` directly or reach it within two steps.

#### `code_test_gate`

Tests to run for `files`, or else for the files changed against `HEAD` and the untracked files. Each test comes with its evidence: `changed_test` (the test file itself changed), `test_map` (a test refers to a changed definition), `static_call` (a test reaches it through callers), `coverage` (covered lines of the definition in `coverage/lcov.info`, when that file exists).

#### `code_history`

Commits that changed the lines of a definition, from `git log -L`. The definition must be in the index.

#### `code_diagram`

Mermaid source (`graph LR`) of a symbol: its callers up to `depth` steps (1 to 3) and the definitions it calls. Pass the text to `render_mermaid`.

### Prompt pointers

With `OMC_CODE_POINTERS=1`, the `UserPromptSubmit` hook (`skill-injector.mjs`) adds up to three definitions that a task prompt most likely means, as an `Index pointers for this prompt` block with `path:start-end name` lines. The request is the prompt without `<task>` and `<issue>` wrappers and without sentences about how to work; secrets are written as `[redacted]`. A prompt without an action word, a low-confidence match (a second candidate within one matched word) and a block that is not ready within 2.5 seconds give no block. The block only points; it never asks for an edit.

With `OMC_CODE_POINTERS_AGENTS=1`, the `PreToolUse` hook (`pre-tool-enforcer.mjs`) for `Agent` and `Task` adds the same block to the subagent prompt through `updatedInput`. The block is computed inside those hooks, which are registered either way: with both switches off no extra hook process starts and nothing from the pointer module is loaded.

---

## Secrets (opt-in group `secrets`)

Secrets kept outside the conversation. The agent asks for a secret by name; the person types the value on a terminal with `omc secret set NAME`, which does not echo it. The agent gets metadata only. The group is off by default: set `OMC_ENABLE_TOOLS=secrets` to enable the tools and the `omc secret` commands, and the hook substitution. The store is `~/.omc/secrets/store.json` (or `$OMC_HOME/secrets/store.json`), mode 0600 in a 0700 directory, written atomically.

No tool here takes or returns a value.

#### `secret_request`

Ask for a secret by `name` with a one-line `reason` and optional `allowedHosts`. Replies `pending` with the command the person runs (`omc secret set NAME`, with each allowed host as `--host HOST`), or `stored` with the metadata when the value is already there. The `reason` is one line of at most 500 characters. The person sees the pending request, with its hosts and reason, in `omc secret list`; the store keeps the newest 32 requests.

#### `secret_list`

List the stored secrets: name, kind, allowed hosts and update time.

#### `secret_delete`

Delete a stored secret by `name`.

A subagent cannot call `secret_request`: the PreToolUse hook refuses it while the group is enabled. Name validation: `^[A-Z][A-Z0-9_]{1,63}$`.

CLI: `omc secret set NAME [--kind protected|env] [--host HOST]... [--value-file FILE]`, `omc secret list` (stored secrets and pending requests), `omc secret delete NAME`. `set` reads the value from the terminal unless `--value-file` is given. `protected` is the default kind.

### 1Password items

CLI: `omc secret op NAME --ref op://VAULT/ITEM/FIELD --policy auto|approve|deny [--grant-ttl-hours N] [--host HOST]...`, `omc secret approve NAME`, `omc secrets audit --op`. The store keeps the reference and the policy, not the value. The hook substitutes the marker as for an env secret, but the policy decides first: `auto` items are used, `approve` items only under a grant that the person gives on a terminal with `omc secret approve NAME` (the grant lasts `--grant-ttl-hours`, default 1), and `deny` items never. The value is read with `op read` when the command runs, through a service account token in `secrets/op-token` of the secrets directory (`~/.omc/secrets`, or `$OMC_HOME/secrets`), mode 0600 or narrower. The command reads the value before it starts: when the read fails, the command does not run. A reference may contain spaces in its vault, item or field names. The output of a command that used an item is masked with its value, which the PostToolUse hook reads again in memory for that purpose (audited as `read`, reason `output masking`); when that read fails, the output is not masked for that item and a notice names it. Each decision is written to `audit.sqlite` next to the store (table `secret_audit`: time, name, decision, reason; never a value or a reference). The read itself is audited before its value is printed: when that row cannot be written, no value leaves. The `allow` row is written when the command is rewritten, before the person's approval, so it records that the policy allowed the use, not that the read happened; the read has its own row (`read` or `read-failed`). Output masking covers stored values only, so a 1Password value is not masked in tool output: a command whose output can echo the value (for example `curl -v` with the value in a header) puts it in the transcript, so use an op item only in commands whose output does not carry the request. The owner probe `node scripts/op-probe.mjs op://VAULT/ITEM/FIELD` runs one real read and prints only its status and length; the tests use a fake `op`.

Notification secrets can come from 1Password as well: `secrets.op` in `.omc-config.json` maps a variable name (the same names as `secrets.command`) to an `op://` reference. It is read only while `OMC_SECRETS_OP=1`, and values are read again after 300 s; a failed read is tried again after 5 s. `helperTimeoutSeconds` (default 3) limits one helper run: the command and all reads together. Hooks cap it at 1 s; the GitHub tools and `omc factory listen` use it alone. In a hook, a name that the cap runs out before is not read in that call, and the next hook starts again in configuration order, because the order is kept only in the process. A successful `command` run is kept for the process, and a failed one is tried again after 5 s. Stopping a read does not run `command` again. `omc secrets check --helper` lists each name with its status.

### Kinds

- `env`: a plain value. The hook replaces `{{omc-secret:NAME}}` in a Bash command with `${OMC_SECRET_NAME}`, quoted where the marker stands bare, and reads the value before the command: `OMC_SECRET_NAME="$(omc secret get NAME --nonce N)" && { ... }`. A failed read stops the command. The nonce is one use and valid for ten minutes, the time a person may take to approve the command. A command the model writes with `omc secret get` or `omc secret proxy` (not `omc secret proxy doctor`) is refused: the model writes the marker, and the hook writes both commands. The host check reads the text of the command: every `http(s)://host` in it must be in `allowedHosts`, and at least one must be there. It is a guard, not a sandbox.
- `protected`: the command runs as `omc secret proxy --names NAME -- bash -c '<command>'`. The command sees `NAME=__omc_secret_NAME__`, never the value. `omc secret proxy` starts an egress proxy on `127.0.0.1` for that one command. The proxy ends TLS with a leaf certificate from a local CA in `~/.omc/secrets/ca/` (made with `openssl`), and puts the value into headers and bodies only for a host in `allowedHosts`. A request that carries the placeholder for another host, or for any host over plain `http` that is not loopback, gets 403; a request without the placeholder passes unchanged. The value goes to an allowed host on any of its ports. The proxy verifies the upstream against the system CA bundle and the file that `NODE_EXTRA_CA_CERTS` names in the environment of `omc` (not the one the command gets); an unreadable file is reported and skipped. A certificate is made for a host name of letters, digits, `_`, `.` and `-` up to 253 characters, and a trailing dot is dropped before the check against `allowedHosts`, so `host.` is judged as `host`. The proxy takes a random credential for each run: `HTTP_PROXY` and `HTTPS_PROXY` carry it (`http://omc:TOKEN@127.0.0.1:PORT`), and a request without it gets 407, on CONNECT and as an absolute URL. A header value with a line break or a character outside Latin-1 gets 502 and no value is sent. Each decision is one row in `~/.omc/secrets/egress.jsonl` with names and hosts, never a value. The command's environment trusts the CA through `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS`.

`omc secret proxy doctor` checks `openssl`, the CA certificate, the system CA bundle and the parent proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and their lowercase forms). The proxy refuses to start while one of them is set: run Claude Code without these variables, or store the secret with `--kind env`. Protected secrets need openssl and a system CA bundle; `env` secrets need neither. Protected secrets are supported on Linux and macOS only: the bundle is looked up in the usual Unix places, so on Windows `omc secret proxy` stops with `no system CA bundle found`.

The proxy connects to the upstream itself and cannot pass through a parent proxy. When `HTTPS_PROXY`, `https_proxy`, `HTTP_PROXY` or `http_proxy` is set in the shell, `omc secret proxy` refuses to start and names the variable; unset it in that shell and run the command again. An absolute `https://` URL sent to the proxy without CONNECT goes over TLS, verified against the system CA bundle like a tunnel, so a server with an untrusted certificate gets 502. Each secret takes at most 32 allowed hosts.

Substitution covers headers and bodies only. A placeholder in a URL path or query, or inside an encoded value such as a Basic-auth header, is sent as the placeholder text and the request fails at the server.

Limits: a Bash command with a marker asks the person before it runs (the decision shows the command as written), in every permission mode. For a `protected` secret the command that Claude Code checks against its permission rules is the wrapped one (`omc secret proxy ... -- bash -c ...`), so a deny rule written for the original text does not match it; the question shows the original, and the person decides. A service that echoes a request header back returns the value in its response, and the command's output then carries it. Markers run in Claude Code only: Codex refuses a command with a marker. A marker inside single quotes is refused, and so is a marker whose name is not in capitals. The file tools (Read, Grep, Glob, Edit, Write) and Bash commands that name the secrets directory or its `store.json` cannot reach the store. A Grep or Glob whose search root contains the store, such as one run in the home directory, is refused: search a narrower directory. This is a guard, not a sandbox: a command can still reach the file by indirection. `protected` values stay out of the command's process only while the command goes through the proxy.

Limits of a wrapped command: it runs as `bash -c` in a child of `omc secret proxy`, not in the session's shell, so `cd`, `export`, functions and aliases from earlier Bash calls are not there, and a `cd` or `export` made in the wrapped command is lost when it ends. The proxy keeps each request body in memory up to 16 MiB; a larger request of a wrapped command gets 413 with that reason, whatever its host and placeholder, because every HTTP(S) request of the command goes through the proxy.

### Masking

While the group is on, the value of every stored secret (a 1Password item's value is read again for this, see 1Password items) and its base64, base64url, hex, URL-encoded and JSON-escaped forms are replaced with `[REDACTED]` in the output of tools (PostToolUse). Values shorter than four characters are not masked. The credential patterns are off by default; `OMC_REDACT_TOOL_OUTPUT=1` turns them on. The same values are masked in the prompt that memory recall sends (judge, reranker, external memory search) and in the candidates that memory capture writes, where a candidate that holds a stored value is not kept. While the store cannot be read, memory recall sends nothing for the turn and memory capture writes nothing. Not masked: the output of a failed Bash call (PostToolUseFailure), and encodings other than those listed, such as a value inside a larger base64 text. When a value that the command used cannot be read to mask it (a 1Password read that fails, or a store that cannot be read), the whole output of that command is replaced by a notice that names the item or the store and the reason, and no value is shown. The 1Password reads of one command share one budget: 4 s in PostToolUse and 1.5 s in PostToolUseFailure, whose hook timeout in `hooks/hooks.json` is 3 s; an item whose read starts after the budget is spent counts as unread. A 1Password value is masked only in the output of the command that names its item (`omc secret get NAME --nonce` or a `{{omc-secret:NAME}}` marker); a later tool result, such as a file that command wrote or the output of a background task, is not masked with it.

### Owner probe

`OMC_SECRETS_PROBE=1` makes the standalone server record the capabilities that the client declares at initialize, in `~/.omc/state/secret-probe.json`. `node scripts/secret-probe.mjs capabilities` prints the record. `node scripts/secret-probe.mjs transcript FILE VALUE` counts how often a probe value appears in a session transcript. The probe needs a logged-in Claude Code session and is run by the owner.

## Loopback tool invoke (`omc tools serve`)

`omc tools serve` serves `POST /tools/invoke` on `127.0.0.1` (`--port`, default 8765). `omc tools call NAME --args '{...}'` runs one tool through the same policy and prints the response envelope. Nothing runs until one of the two commands is started. The server needs a token of at least 24 characters in `OMC_TOOLS_HTTP_TOKEN`, sent as `Authorization: Bearer`. A request with an `Origin` header, or with a `Host` that is not loopback, gets 403; ten failed token attempts in a minute answer 429 until the minute passes; a body over 1 MiB gets 413.

A tool runs when it is read-only and outside the opt-in and desktop groups, or when `OMC_TOOLS_HTTP_ALLOW` names it (comma-separated). A tool of an opt-in group or of the desktop group needs its allow entry even when it is read-only, and so do `external_memory_search` and `external_memory_get`. `external_memory_forget` is never reachable here, because the host must ask the user before each deletion. `python_repl` and the secrets group are never reachable here, and a tool whose group is off in `OMC_DISABLE_TOOLS` answers 404.

`idempotencyKey` replays the stored result of an idempotent tool for five minutes, for the same tool, the same arguments and the same key. An error result is not stored, and at most 256 results are kept. A `sessionId` is refused: the endpoint runs in the session of the server. `omc tools call` exits 1 when the policy refuses the call or the tool answers an error result.

## Remote Tasks

Runs a task on another host that runs OMC, through ssh. Registered only when `OMC_ENABLE_TOOLS` names `remote`. The host is a name from the ssh registry (see [SSH](#ssh)).

The other host keeps control of what runs. Its `scripts/remote-serve.mjs` is the forced command of an authorized ssh key, so the key's line is the grant:

```
command="node '<OMC install>/scripts/remote-serve.mjs' --grant NAME",restrict <public key>
```

`omc remote grant NAME --worker` prints the same line with `restrict,pty` in place of `restrict`, so the key may also attach to a worker's terminal. Only a grant with the `worker` operation needs it.

The other host reads these files from its OMC config root: `OMC_HOME` when it is set, otherwise `$XDG_CONFIG_HOME/omc` (default `~/.config/omc`) on Linux, and `~/.omc` on macOS and Windows:

- `remote-workspaces.json`: a JSON array of absolute workspace paths it trusts. A workspace is compared after symlinks resolve. Any other path is refused with `workspace_not_trusted` before claude starts.
- `remote-grants.json`: the operations each grant may run, as `{"<grant>": {"ops": ["task", "overview", "worker"]}}`. A grant with no entry may run `task` only; an entry is the full list. Bad JSON, a wrong shape or an unknown operation name refuse every request except `status` with `grants_invalid`, before anything runs. `omc remote allow` and `omc remote deny` write it with mode 0600.
- `remote-ceiling.json`: `{"permission_mode": "default"}` by default. A requested mode above the ceiling is lowered to it. Only the host's owner changes this file. `worker_probe`, `worker_prepare` and `worker_start` need a ceiling of `bypassPermissions`; a lower one refuses them with `worker_needs_bypass_ceiling`.
- `remote-runs/<grant>/`: the run slots of a grant. A grant runs 16 tasks at a time; the 17th gets `grant_limit`. Worker operations take no slot, but each worker agent holds one while it runs.
- `remote-workers/<worker_id>/`: the home of one remote team worker of a grant: its spec, its git worktree, and its state under `.omc/state/team/<team>`. The host needs `tmux` and `git` for workers.

On the calling host, `remote-pools.json` in the same config root names pools of registry hosts: `{"pool": ["b", "c"]}`. A `host` that is a pool name goes to the first member, in list order, whose remote runner reports a free slot. No free member is `remote_pool_full`. A pool name that is also a registry host name is the host. Members that are not registered hosts are skipped with a warning.

A run is `claude -p --output-format stream-json --verbose --permission-mode <mode> --permission-prompts none` in the workspace. Its events are `accepted`, `waiting`, `first_turn`, `completion`, `settled`, `error`, and `keepalive` every 15 seconds. Closing stdin stops the run and its claude process.

### Tool

#### `remote_task`

`remote_task {host, workspace, task, model?, permission_mode?, timeout?}`. The reply is the remote result text, capped at 8000 bytes, and comes back as untrusted data. Every event of the run is kept in `<OMC state root>/state/remote/<id>.jsonl`: `.omc/state/remote/` in the project, or under `OMC_STATE_DIR` when it is set. The reply prints the full path. A run whose log would pass 8 MiB is stopped. A host without a free slot is an error, never a local run. A registry host that does not answer the runner's status probe is refused before the task is sent, so a plain login shell never receives it. A line from the host longer than 64 KiB stops the call. `timeout` is in seconds, 1 to 3600, default 600.

### Grants on the host

`omc remote` manages the grants and live runs on the host that runs the tasks. `omc remote grant NAME --pubkey FILE` prints the authorized_keys line for a public key, and prints `grant NAME allows: ...` on stderr when `remote-grants.json` has an entry for NAME. `omc remote list` shows the live runs; a worker agent is listed with its worker id.

`omc remote allow NAME OP` adds an operation to a grant and `omc remote deny NAME OP` removes it. `OP` is `task`, `overview` or `worker`; another name fails with `unknown operation OP; known: task, overview, worker`. The name `worker` is a grant permission only, not a request operation: a request named `worker` is refused with `unsupported_op`.

`worker` lets the key run the worker operations of a remote team worker, described in [Remote team workers](#remote-team-workers). It needs the `restrict,pty` key line from `omc remote grant NAME --worker`, and a `remote-ceiling.json` of `bypassPermissions` for `worker_probe`, `worker_prepare` and `worker_start`. A grant with `worker` lets its agents run as the account of this host, so grant it only to a key you trust with that account. `task` and `overview` gain nothing from it. `allow` and `deny` print the list the grant now has, for example `grant laptop now allows: task, overview`. A grant with no entry starts from `task`.

A request names its operation with `"op"`; a request without it is a `task`. An operation the runner does not know is refused with `unsupported_op`; one the grant lacks with `op_not_allowed`.

`overview` returns a summary of the agents on this computer: the session names and their directories, what each agent waits on, the questions of the queue items, the last answers, the goal titles and failure reasons of ultragoal, the names of blocked missions and of teams, and, for a team worker with no transcript answer, the last three lines of its terminal (not for a Claude worker with no recorded conversation). Off-record sessions are left out, with their workers and mission items. Goal titles, goal failure reasons and team names are not filtered by off-record. A team worker is left out only when its own session is off-record. Off-record is read from the marker files under the Jev log directory: `OMC_JEV_LOG_DIR` when it is set, else `~/.omc/state/jev`. A forced ssh command has none of your shell variables and does not see `CLAUDE_CONFIG_DIR`, so the overview reads `~/.claude/settings.json`; a custom `OMC_JEV_LOG_DIR` must therefore be in the `env` block of that file, or the overview does not see the markers. The summary is not limited to the trusted workspaces, and it does not take one of the grant's run slots. It runs `attention --agents --json --exclude-off-record` through the bundled OMC CLI, in the home directory, with a limit of 8 s; a timeout, a failure or a missing CLI file is refused with `overview_failed`. The text comes back in parts. Closing the connection stops it. `allow NAME overview` adds a line that says what the key can now read.

`omc remote revoke NAME` removes every operation except `task` from the entry of a grant, `worker` included, and then stops its live runs: task runs and worker agents alike, since a worker agent holds a run slot too. A stopped worker agent records `terminated` as its exit reason. The permissions go first, so no worker operation and no `overview` can start between the stop and the removal; `task` stays, so a new task run is accepted until the grant's line is removed from `authorized_keys`. If the permissions cannot be removed, the runs are still stopped and the command exits with that error. An entry left with only `task` is removed; an entry with nothing left is kept as `"ops": []`, which allows no operation, not even `task`. A key added later under the same name therefore does not inherit `overview`. It prints `removed the extra permissions of grant NAME` when it removed something. Removing the grant's line from `authorized_keys` stops new runs.

### Remote team workers

A remote team worker is an agent that runs on another host that runs OMC, in a git worktree of a repository there. The leader is the computer that runs `omc team`. It starts the worker, sends it the task and the messages, and takes back its commits and files. The host decides what runs: its grant, its trusted workspaces and its ceiling (see [Grants on the host](#grants-on-the-host)).

`worker_start` runs the agent through `omc team remote-exec <worker home>`, a hidden command of the OMC CLI that `omc team --help` does not list.

#### Host preparation

On the host, as the account that runs the agents, in this order:

1. Install OMC, `tmux`, `git`, and each agent the workers use.
2. Clone the project. Its repository root must be a git repository on the host. The host must have one of the leader's last 500 commits, or the start is refused with `repo_unrelated`; the leader sends the commits after that one in a bundle.
3. Add the absolute path of the clone to `remote-workspaces.json` in the OMC config root.
4. Set `remote-ceiling.json` to `{"permission_mode": "bypassPermissions"}`. Only the owner of the host changes this file.
5. Run `omc remote grant NAME --worker --pubkey FILE` and put the printed line in `authorized_keys`.
6. Run `omc remote allow NAME worker`.

On the leader, add the host to the user registry. `--root` is the workspace used when the worker spec gives no path:

```bash
omc ssh add build build.example.com --root /srv/app
```

A host that is only in the project registry is refused.

#### Starting a team with remote workers

```bash
omc team 1:claude,1:codex@build "fix the login tests"
omc team 1:claude,1:codex@build:/srv/app "fix the login tests"
```

A worker segment is `N:agent-type[:role]`, then optionally `@host`, then optionally `:/absolute/path` on that host. `2@build` starts two workers of the default agent on `build`. Without a path the worker uses the `--root` of the host's user registry entry; a host with neither is refused. A path cannot contain a comma or a space. A segment with an `@` that does not have this form is an error, never task text, so `1@build:` and `1:codex@` are refused. Each remote worker runs on one host, and different workers of a team may use different hosts.

Before the team state is created, the leader:

1. asks each host for its state with `worker_probe`, sending the leader's last 500 commits so the host can find the base commit;
2. sends the leader's commits after the base as a bundle, unless the host already has `HEAD`, and prepares the worker's copy there on branch `omc-remote/<worker_id>`;
3. writes `remote.json` (mode 0600) in the worker folder and starts the worker's panel, `omc team remote-attach --spec <remote.json>`.

The panel starts the agent on the host once the sync link is up. The leader waits up to 60 seconds for the link to show this launch attempt connected, then up to 180 seconds from that first connection for the host to report the agent started. A reconnect does not restart the 180 seconds, and a link that reconnects does not end the start. The panel gives up 10 seconds sooner (50 and 170 seconds) and records its end on the link with the reason `the host did not get the worker ready in time`, so the leader usually reads that reason. When the leader's own limit runs out first, the start fails with `startup_ack_timeout`. A link that ends before the agent started fails with `worker_startup_not_ready:<the link's reason>`, or with `worker_startup_not_ready:remote_agent_ended` when the link gives no reason.

The host reads the agent's readiness wait from `OMC_TEAM_READY_TIMEOUT_MS` in the environment of its `remote-exec` process. The value is clamped to 30 to 120 seconds, and 30 seconds applies when it is unset or not a whole number. The start request carries only the launch attempt and the session to resume, so the leader's value does not reach that wait. The start passes no `-e` to `tmux new-session`, so the agent's session gets the variable only from the environment of the `omc-remote` tmux server (`tmux -L omc-remote`). Set the variable where that server starts, then restart that server; restarting it also stops the agents it runs on the host.

The start is refused before the team state is created for these:

- `Host "ghost" is not in the user ssh registry.`
- `Host "api" comes from the project registry. Add it to your user registry to run workers on it.`
- `Host "bare" has no workspace: give the worker a path or set "root" in the user registry.`
- `The workspace of host "build" must be an absolute path on that host.`
- `This session is off-record, so no worker is started on "build".`
- `Remote workers cannot be combined with <feature>.` where the feature is `auto-merge`, `OMC_TEAM_PR_FLOW=1`, `OMC_TEAM_STACK_BASE=1`, `OMC_TEAM_RESUME_BRANCH`, `a container backend`, `--repos`, `a custom provider` or `a CLI account`.

A remote worker's model and effort are fixed. Only the model written in `team.roleRouting.<role>.model` for the provider that role runs reaches the host; a Claude tier (`HIGH`, `MEDIUM`, `LOW`) reaches it as the alias `opus`, `sonnet` or `haiku`. A tier written for another provider sends no model, and neither does a worker that starts without a task. Without a written model the host uses its own default. `omc team retry` with `--model` or `--effort` on it is refused with `remote_launch_settings_fixed`. A plain retry first stops the worker's agent on the host, then starts a new one in the same copy.

#### Files

The leader sends the files under the worker's `files/in` folder to the host, and the host sends its `files/out` files back to the leader. A file is at most 64 MiB. A folder holds at most 200 entries, and the two directions count them as follows:

- Leader to host: the first 200 entries of a folder under `files/in`, by name, are sent, and the others are not. A name that is not a safe path is not sent either. Both are listed in the worker's `remote.log` as `not sent`.
- Host to leader, `files/out`: the host counts only the files of a folder, not its subfolders, and sends at most 200 of them. A file past that is not sent. The host reports it as the link's `last_error`, as `workers/<worker>/files/out/<path>: more than 200 files in one directory`. The link's `last_error` keeps that message until the link reconnects or the host reports another error; `remote.log` has no line for it, and the file stays on the host.
- Leader refusing a file from the host: a new file is refused when its folder already holds 200 entries that are not folders. A new folder is refused when its parent holds 200 entries of any kind, so the leader can refuse a folder whose files the host has sent. A file that replaces an existing one is never refused for the limit.
- On a system that ignores letter case, such as macOS or Windows, a file or folder whose name differs only in letter case from an entry the leader holds is refused with the reason `the leader holds this file under another form of its name: <name>`, where `<name>` is the entry the leader holds. A Windows 8.3 short name of such an entry is refused the same way, and the reason gives the long name. Only macOS takes another Unicode form of a held name as the same name, and stores the file over it. On another system, a name that is found in another Unicode form is refused the same way; where the two forms are two different files, both are stored.

A file under `files/out` that the leader refuses is written to `remote.log` as `<path> was not stored: <reason>`, where `<path>` is the wire path, such as `workers/<worker>/files/out/Report.txt`. The leader keeps the file it had, and `remote-link.json` does not record it. The copy on the host keeps that file, and `omc team shutdown` keeps the copy with `files_not_sent` while the file is still refused at its version.

A file under `files/in` that the host refuses is written to the leader's `remote.log` as `<path> was not stored by the host: <reason>`, for example `workers/<worker>/files/in/Report.txt was not stored by the host: the host holds this file under another form of its name: report.txt`. The host does not keep that file, so it exists only in the leader's `files/in` folder. A file that is not sent (see the limits above) is not on the host either.

#### Connection loss

A lost link does not stop the agent. While the link is down, the panel drops the keys typed into it, and it opens a new connection after a pause of 1, 2, 4, 8 and 16 seconds, then 30 seconds between attempts. The count starts again once a connection has stayed up for 60 seconds. A file that the leader has not confirmed is sent again on the next connection. A verdict is stored only after its commits are in the leader's repository. Ctrl+C while the link is down stops the panel's sync, with exit code 130.

#### A verdict the leader cannot take

A verdict is stored only after its commits are on the leader's worker branch. When the leader's copy of the worker has another branch checked out, or a file in it blocks `git merge --ff-only` (`remote_merge_failed`), the verdict is held and the panel keeps the connection:

- The verdict is not answered, so the host keeps it. While the link is open, the sync judges it again at each lease renewal, every 5 minutes. This timer is separate from the pauses between connection attempts. The verdict is also judged at once when the host sends its bytes again, and after a restart of the panel once the host has sent them. There is no time limit.
- The link stays `connected`, and the reason is in its `held` field in `workers/<worker>/remote-link.json`; `last_error` repeats it, unless the host reports an error of its own. The panel prints the reason once for each change of its text. The leader shows the held work as `remote_work_held` while the worker has open tasks: `omc team status` prints `kind=remote_work_held`, and `omc team wait` ends with `worker_remote_work_held`.
- Other files and messages go on. Another verdict is held too while the branch cannot move. A second verdict for the same path, such as a new verdict the agent writes, replaces the held one.
- A later head that does not continue the head the verdict was held at keeps it held while the agent runs, and is refused with its reason once the agent has ended or the run only drains. A verdict is stored at a later head only when that head continues both the head it was held at and the commit the leader's branch is on. A head that does not contain the leader's commit is refused at once with `remote_history_rewritten`, whatever the state of the agent. When the leader's branch cannot move to a later head for another reason (`remote_merge_failed`), the verdict is held in the same way as a head that does not continue. A new verdict the agent writes (other bytes) replaces the held one and is judged at the head the host has now, without the check against the held head, but it still needs the leader's commit in that head. A verdict stored at a later head that continues the held one covers every commit the host added after the hold, including a commit that reverses the work the agent judged: the leader checks only that the held head and the commit the leader's branch is on are ancestors of the later head.
- The sync does not end while a verdict is held and the agent runs. When the host reports the agent ended, a held verdict whose bytes arrived on this connection is judged at once. Any other held verdict is judged at the next lease renewal, at most 5 minutes later, and each held verdict is judged once more when the run has drained. A verdict is stored if its branch can now move and its head continues the one it was held at; otherwise it is refused with its reason, since no further retry follows. The sync ends once the host has drained the run and no verdict is held; the verdicts still held are refused then. A verdict restored from the link without its bytes is dropped when the run has drained, since the host sends nothing more.

A verdict can also end refused or dropped. Each kind is kept in `workers/<worker>/remote-link.json` for the attempt that made it, up to 16 of each, and the oldest is forgotten first:

- Refused (`rejected_verdicts`): the leader does not store the verdict for its version or head. A verdict that cannot be stored is refused at once when the agent has ended or the run only drains, since no retry follows; a verdict held while the agent runs is refused the same way at the first retry after the run drains. The cases are a branch that cannot move (`remote_merge_failed`), a host that reports no head, a worker history rewritten after the hold (`remote_history_rewritten`), a branch fetch that fails for another reason (refused at once, whatever the state), and a verdict file the leader cannot store, for example because its content is not a valid verdict. A refusal of the same bytes stands for the same version in the same attempt. A refusal that depends on the repository is judged again under the head it was held at, and a new version of the verdict is judged afresh.
- Dropped (`dropped_verdicts`): the leader does not try the verdict again. This happens to a held verdict restored from the link when the host drains the run without sending its bytes, and to a verdict that the host reports with an error that names its path. That host error is not always final: while the agent runs, the host retries a verdict whose commit failed, and the leader stores it when the retry works. For any other such host error, the host sends the verdict again only when its head or its file changes. A drop stays until a verdict of the same path is stored.

A refusal or a drop shows in these places:

- `remote.log`: `<path> was not stored: <reason>` for a refusal, and `<path> was dropped: the host drained without sending its bytes` for a held verdict that a drained run left without its bytes. A drop from a host error is not logged here.
- `remote-link.json`: `last_error` shows the reason while it stands, and the verdict is in `rejected_verdicts` or `dropped_verdicts`. After a reconnect, `last_error` no longer shows a dropped reason, so `dropped_verdicts` is the lasting record of a host refusal.
- The panel, once when its sync ends normally: `[omc] the verdict of <worker> was not stored: <reason>`.
- `omc team shutdown`, on stderr: `[team/runtime-v2] The verdict of <worker> was not stored: <path>: <reason>`, once for each pair of path and reason. The path is left out when the reason already starts with it. A worker that never ran reports the verdicts in its link record too. When the cleanup of a remote worker fails without `--force`, the shutdown stops with `worker_remote_cleanup_failed`, and the same verdict lines follow that error, one per line, without the `[team/runtime-v2]` prefix.
- The worker, when the leader refuses the content of a verdict the worker sent: a message from the leader that reads `The leader did not store your verdict <path>: <reason>. The verdict must be sent again with changed content.`

For a held verdict, a person fixes the cause in the leader's copy of the worker: check out the branch the reason names, and remove what blocks the fast-forward. Do not commit on that branch while fixing it: a commit the host does not have makes the next try refuse the held verdict with `remote_history_rewritten`. The next try moves the branch by itself, so no command is needed. To move it at once, run `git merge --ff-only refs/omc/remote/<worker_id>` on that branch in the copy. A rewritten history on the host is fixed there. A verdict that is already refused is judged again only when the host sends it again, which happens when its head or the verdict file changes; a fix in the leader's copy does not store it.

If the connection is lost while a verdict is held, the panel keeps the verdict and the head it was held at, and judges the same verdict against that head when the host sends it again. A restart of the panel keeps that head too, whatever its launch attempt: the panel writes each held verdict's path, head and hash into `workers/<worker>/remote-link.json`, and the restarted panel takes them back. The verdict's bytes are not kept there, so the restarted panel judges the verdict against that head only when the host sends its bytes again. A panel of another launch attempt takes them back the same way, since the host sends the same bytes under the same path. It does not take back the `held` reason, which stays empty until the verdict is held again. A panel that ends with an error, such as a failed start, writes the held verdicts and their `held` reason too. While the link reconnects, `last_error` holds the connection's message, and `held` keeps the reason until a fetch of the branch succeeds. Once the link is connected, `last_error` holds the reason again unless the host reports an error of its own; `held` keeps the reason until that fetch succeeds. A run that only drains, such as `omc team shutdown` or recovery, does not hold a verdict whose merge failed: it is refused with the reason.

#### Recovery

When a worker's agent or panel is lost, `omc team api recover-worker` first asks the host for the worker's state, within 15 seconds:

- No answer, or the host refuses the question: the leader records `worker_liveness_unknown` and changes nothing, including the task files. Run recovery again when the host answers.
- The agent is still alive on the host: the leader reattaches to it. Its in-progress tasks keep their claim tokens and leases, and nothing new starts.
- The agent is gone: the leader replaces it. A new agent starts in the same copy, and its tasks get a new claim token. When the host has not drained the worker, the leader first syncs the copy and fetches its branch, so a task that the old agent finished is not given out again.

For a local worker the call waits for `timeout_ms` from 180000 through 300000 (180000 when it is absent). For a remote worker the client waits up to 480 seconds: `timeout_ms` is still checked against 180000 through 300000, but it does not change that wait.

The choice is recorded once in `<recovery_id>.remote-mode.json`, so running recovery again takes the same path. A conversation is resumed through `resume_session_id` in `remote.json`. Replacing the agent keeps the copy and its commits on the host.

#### The 24-hour limit

If the leader has not contacted the host for 24 hours, the host stops the agent, writes the exit reason `leader_gone`, and keeps the copy. See [Leader contact and the 24-hour limit](#leader-contact-and-the-24-hour-limit) for what counts as contact.

#### Sleep and wake

`omc team sleep <team>` parks each remote worker first: its agent stops on the host, and the copy and its branch stay there. The leader then waits up to 60 seconds for the sync to end on its own before it stops the panel. If the host does not answer, or the sync does not end in that time, the worker is not stopped and its pane stays. The command then exits with code 4 (partly asleep).

`omc team wake <team>` starts the agent again on the host, in the same copy. The local start check does not apply to a remote worker's agent, which runs on its host, so a missing local agent binary does not block the wake.

#### Shutdown and the copy on the host

`omc team shutdown <team>` handles the remote workers one at a time. For each worker it stops the agent on the host, fetches the worker's commits, verdict and files to the leader, and then removes the copy on the host. The copy is kept instead when the host finds unsaved work:

- `dirty`: the copy has uncommitted changes.
- `not_fetched`: the copy has a commit that the leader has not fetched.
- `undelivered`: the worker is not drained, so a file or message is not yet confirmed.
- `files_not_sent`: a verdict or a file under `files/out` was refused, by the leader or by the host.

A kept copy is reported with `Unsaved work was kept on build: <path> (<reason>: <description>)`, the reason being one of the four above, for example `(dirty: the copy has uncommitted changes)`. `--force` does not change this. If the host does not answer, shutdown fails with `worker_remote_cleanup_failed:<worker>: <message>` and keeps the team state, so running shutdown again after the host is back retries the cleanup. With `--force` the shutdown goes on and prints `Remote worker <id> on <host> may still run. On that host run: omc remote revoke <grant>`. When the leader's session ended, the team state is kept even with `--force`. A local copy with unmerged commits still gives `worktrees_preserved`, as before.

What stays on the host after shutdown:

- A removed copy leaves nothing of the worker on the host. Its commits are in the leader's repository, on the worker's branch and under `refs/omc/remote/<worker_id>`.
- A kept copy stays as it is: `remote-workers/<worker_id>/` (spec, git worktree and team state) with its branch `omc-remote/<worker_id>` and its ref `refs/omc/remote/<worker_id>` in the host's repository.
- The grant, the trusted workspaces and the keys are not changed by shutdown.

To get the work of a kept copy, fix the cause. While the team state exists, run `omc team shutdown <team>` again: the leader fetches the copy and removes it once no unsaved work is left. A shutdown that ends `cleaned` removes the team state, with `remote.log`, `remote-link.json` and the verdict records, even when a copy is kept. After it, the copy on the host holds the refused verdict. A refused verdict is not sent again while its head and its file stay the same, so its copy is kept. Read the verdict there, at `<OMC config root>/remote-workers/<worker_id>/.omc/state/team/<team>/workers/<worker>/verdict.json` (or `verdict-<task>-<attempt>.json`). Then either apply it by hand, or fix the cause and have the agent write the verdict again while it runs; a changed file makes the host send it again. The OMC config root is `OMC_HOME` when it is set, otherwise `${XDG_CONFIG_HOME:-~/.config}/omc` on Linux and `~/.omc` on macOS and Windows. To read the work on the host, `git -C <worktree of the copy> log` shows its commits, and `git -C <repository> log refs/omc/remote/<worker_id>` shows the commits the leader has fetched. If the leader reports `remote_branch_switched`, the host's worker branch does not hold the worker's commits. Run `git switch omc-remote/<worker_id>` on the host, then run the same command again.

#### Errors

Errors and warnings on the leader. Host-side errors are listed in [Protocol](#protocol).

- `worker_liveness_unknown`: recovery could not reach the host. Nothing changed.
- `worker_remote_cleanup_failed`: a worker could not be fetched or stopped. The team state is kept.
- `worker_remote_stop_unverified:<cause>`: a remote worker's agent could not be parked on the host before a retry. The cause is the host's error code, `worker_missing` when the host has no copy of the worker under the current grant, or `host_error` when the error has no code. The task is not changed. A sleep that cannot park a remote worker leaves it running, as described under [Sleep and wake](#sleep-and-wake).
- `worker_stop_unverified`: a local worker's provider could not be proven stopped before a retry. The task is not changed.
- `host_outdated`: the host's `worker_probe` answer has another worker protocol than 2. Nothing else is sent to that host. Update OMC on the host, then start the team again.
- `remote_launch_settings_fixed`: `omc team retry` was given `--model` or `--effort` for a remote worker.
- `startup_ack_timeout`, `worker_startup_not_ready:remote_agent_ended`: the link did not connect within 60 seconds, the host did not report the agent started within 180 seconds after that, or the agent ended.
- `remote_result_not_fetched`: the leader could not fetch the worker's head. The command stops.
- `remote_branch_switched`: see above.
- `remote_history_rewritten`: not fatal. The verdict is refused with this message, and the panel does not try it again. A verdict that was already held can stay held instead, as described in [A verdict the leader cannot take](#a-verdict-the-leader-cannot-take). The commits stay in `refs/omc/remote/<worker_id>`, and the link records the message.
- `remote_merge_failed`: not fatal. While the worker runs, the verdict is held and tried again, as described in [A verdict the leader cannot take](#a-verdict-the-leader-cannot-take); a run that only drains, or an agent that has ended, refuses it. Shutdown warns with the same message. The commits stay in `refs/omc/remote/<worker_id>`, and the link records the message.
- `repo_unrelated`: the host's clone has none of the leader's last 500 commits. Fetch the project on the host first.

#### Limits

- A remote worker is set when the team starts. Remote workers cannot be added to a running team.
- A team has one repository. Each remote worker has one copy of it on its host.
- Remote workers cannot be combined with the features listed under starting a team.
- A local team works as before, with the same state and commands.

#### Consent

`worker` is off by default. A grant has it only after `omc remote allow NAME worker`, and `omc remote deny NAME worker` takes it away. With it, `worker_start` runs the worker's agent in a tmux session on socket `omc-remote`, named after the worker id, in the worker's worktree. The agent runs as the account that runs the runner and gets the files and permissions of that account. The host does not pass a permission mode to the agent. It starts an agent only when `remote-ceiling.json` is `bypassPermissions`.

Enable it on the host with steps 4 to 6 of [Host preparation](#host-preparation). The key line's `restrict,pty` lets the same key run `worker-attach <worker_id>`, which attaches the terminal to the worker's tmux session and detaches other clients of it. It needs a terminal on the connection and the `worker` permission.

To disable it, run `omc remote deny NAME worker`, or `omc remote revoke NAME`, which also removes `overview` and stops the live runs of the grant, worker agents among them. `deny` does not end a worker agent that is already running; end one with `tmux -L omc-remote kill-session -t '=<worker_id>'`, which ends its session and the agent in it. Removing the key line stops new connections. Setting `remote-ceiling.json` back to `default` makes `worker_probe`, `worker_prepare` and `worker_start` refuse with `worker_needs_bypass_ceiling`.

#### Protocol

A worker operation is one JSON request line on stdin, at most 64 KiB, with `op` set to the operation name. Only `worker_put` has a body, and it follows the request line. The grant is the one named by `--grant` in the key line; a `grant` field in the request is not read. The answer is NDJSON on stdout: the events of the operation, or one `error` event with `code` and `message`, which ends the operation. A worker operation takes no run slot and keeps running when the caller closes stdin. Only a `worker_put` body that ends early is refused, and its staged bytes are removed.

A worker id is `<team>-<worker>-<16 lowercase hex digits>`, at most 128 characters, with only lowercase letters, digits and `-`. The team follows the team name rule (`^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$`). The worker name is 1 to 64 lowercase letters, digits or `-`, starting with a letter or digit: `worker_prepare` does not check it, and the agent start refuses a name outside that rule. A worker of another grant looks the same as no worker: operations answer `worker_not_found`, and `worker_state` and `worker_stop` answer `missing: true`.

A path in `worker_put` and `worker_get` is a wire path: names separated by `/`, none empty, `.` or `..`, with no `\`, `:` or NUL. A path that is a link is neither written nor sent. Files move through `workers/<worker>/files/in` (uploads) and `workers/<worker>/files/out` (downloads), which lie in the team state of the worker: `remote-workers/<worker_id>/.omc/state/team/<team>/`. Staged bytes older than an hour are removed by a later upload or download.

An operation that takes the lock of a worker (all except `worker_probe` and `worker_state`) waits up to 30 s for another one on the same worker, then answers `worker_conflict`.

**`worker_probe`**

Request: `workspace` (absolute), `commits` (1 to 500 full lower-case commit ids, 40 or 64 hex digits), and `check` with `agent` (a known agent type) and `model`, `effort` and `role` (each a string or null).

Checks, in order: the ceiling is `bypassPermissions`; `git` and `tmux` are on the PATH; the workspace is on the trusted list; it is the root of a git repository; the agent's binary is found. Answer `worker_probe`: `protocol` (2), `omc_version`, `host_id` (a UUID that the host creates once in `remote-host-id` under the config root), `base` (the first of `commits` that the repository has, or null), and `warnings`, a list of `{level, code, message, fix}`. Warnings come only when `OMC_TEAM_PREFLIGHT=1` is in the runner's environment, and then a preflight problem answers `worker_preflight_failed`. The probe writes only `remote-host-id` and creates no worker directory.

Errors: `capability_unsupported` (a missing tool, or a build without the worker modules), `workspace_not_trusted`, `not_a_git_repository`, `agent_unavailable`, `worker_preflight_failed`, `worker_needs_bypass_ceiling`, `bad_request`.

**`worker_prepare`**

Request: `worker_id` and `spec` with `repo` (absolute, trusted, a git repository root), `team`, `worker`, `agent` (a known agent type), `model`, `effort`, `role` (each a string or null), `base_commit` (full commit id) and optional `initial_prompt`. The spec must not contain `grant`.

Answer `prepared`: `worker_id`, `branch` (`omc-remote/<worker_id>`), and `reused: true` when the worker already has its worktree. The host creates the worktree on `base_commit` in a new branch, the `outbox` and `replies` directories in the worker home, the `files/in` and `files/out` directories, and `spec.json`. The same spec again is accepted; a different one answers `worker_conflict`. When the branch already exists in the repository, the worktree is attached to it and keeps its commits. Otherwise an uploaded bundle of the grant is fetched into `refs/omc/remote/<worker_id>` first, but the new branch still starts at `base_commit`, not at the head of the bundle.

Errors: `workspace_not_trusted`, `not_a_git_repository`, `worker_needs_bypass_ceiling`, `worker_conflict`, `worker_not_found`, `repo_unrelated` (the base commit is in neither the repository nor the bundle), `worktree_failed`, `bundle_invalid`, `bad_request`.

**`worker_put`**

Request: `kind` (`bundle` or `file`), `size` (an integer number of bytes), `sha256` (64 lowercase hex digits) and, for `file`, `path` (`workers/<worker>/files/in/<path>`). Exactly `size` bytes follow the request line. Limits: a bundle is at most 512 MiB and a file at most 64 MiB; a larger `size` is refused before any byte is read.

Answer `stored` with `sha256`. The bytes are staged, then checked against `sha256` once all of them arrived, then placed. A bundle becomes `in-<grant>.bundle` in the worker home, which `worker_prepare` reads. A file replaces the file at its path under `files/in`. A file needs a prepared worker of this grant.

Errors: `bad_request` (a field, a path outside `files/in`, or a body that ends early), `bundle_too_large`, `file_too_large`, `hash_mismatch`, `worker_not_found`, `worker_not_prepared`, `not_a_file` (a directory at the path), `worker_conflict`.

**`worker_get`**

Request: `kind` (`bundle` or `file`); for `file`, `path` (`workers/<worker>/files/out/<path>`); for `bundle`, optional `since` (full commit id).

Answer `file` with `size`, `sha256`, and for a bundle `head` (the tip of the worker's branch), followed by `size` raw bytes. A bundle holds the commits of the branch after `since` when the repository has that commit, otherwise after `base_commit`. A bundle with no new commits, and a file that does not exist, have no bytes: the event carries `missing: true`, with `size` 0 and `sha256` null. After the bytes of a bundle are sent, `refs/omc/remote/<worker_id>` is set to `head`, so git keeps the commits when the copy is removed. `worker_get` records nothing in `delivered.json`.

Limits: a file is at most 64 MiB (`file_too_large`), a bundle at most 512 MiB (`bundle_too_large`).

Errors: `bad_request` (a path outside `files/out`, a link, or a `since` that is not a full commit id), `worker_not_found`, `worker_not_prepared`, `not_a_file`, `bundle_failed`, `worker_conflict`.

**`worker_state`**

Request: `worker_id`. It takes no lock and needs no ceiling. Answer `state`:

- `alive`: `false` unless the run record `run.json` exists and its process is not observed dead.
- `drained`: `true` when no agent is alive and nothing is left with the leader. Nothing is left when every outbox request has its reply in `replies/<id>.json`, and every status file, verdict and file under `files/out` that the host exchanges is in `delivered.json` at its current version (for a link, the version of its target). A removed `provider-failure.json` keeps the worker undrained until its removal is recorded as `null` in `delivered.json`.
- `run` and `launch_attempt_id`: from `run.json`.
- `head`: the HEAD of the worktree.
- `dirty`: `true` when the worktree has a change, counting untracked files. `.omc/state` and the untracked `.claude/settings.local.json` are not counted. A git failure counts as dirty.
- `exit`: `{code, reason}` from `exit.json`.
- `missing: true`, with `alive` false and `drained` true, when the worker has no spec of this grant.

Errors: `worker_state_invalid` (a state file holds the wrong shape), `delivered_invalid`.

**`worker_start`**

Request: `worker_id`, `launch_attempt_id` (required), and optional `resume_session_id` and `expect_attempt_id`. Each id starts with a letter or digit, then letters, digits, `_` or `-`, at most 128 characters.

Under the worker lock, the worker needs its spec of this grant, the `bypassPermissions` ceiling, and its repository on the trusted list (`workspace_not_trusted` otherwise). The start then refreshes the leader contact, as `worker_prepare`, `worker_put` and `worker_get` do. When `expect_attempt_id` is given and no live run has it, nothing starts and the answer is `state` with `alive: false`. When a run is live already, nothing starts and the answer is `state` with `reused: true`. Otherwise the worker needs its worktree (`worker_not_prepared` otherwise), the host writes `start.json` with `launch_attempt_id` and `resume_session_id` in the worker home, starts `omc team remote-exec <worker home>` in tmux, and waits up to 15 s for `run.json` with that launch attempt or for `exit.json`. It then answers `state`.

Errors: `agent_unavailable` (tmux cannot start the agent, or neither a run nor an exit is recorded in time), `workspace_not_trusted`, `worker_needs_bypass_ceiling`, `worker_not_found`, `worker_not_prepared`, `worker_conflict`, `bad_request`.

**`worker_stop`**

Request: `worker_id`, `mode` (`keep` or `remove`; another value is `bad_request`), and optional `fetched_head`, the head the leader has fetched.

The agent is stopped first: SIGTERM to its process when its identity matches the run record, SIGKILL to its process group after 5 s if it is still there, then the tmux session ends. When the agent is still alive, or its identity cannot be read, the answer is `worker_conflict` and nothing is removed. A worker with no spec of this grant answers `stopped` with `missing: true`; the bundle of this grant is removed, and the directory when nothing else is in it.

Mode `keep` then answers `stopped`. Mode `remove` keeps the copy when one of these holds, and answers `stopped` with `kept` (the worker directory on the host) and `reason`. The first reason that holds is given:

- `dirty`: the worktree has a change, as in `worker_state`.
- `not_fetched`: the worktree HEAD or the tip of `omc-remote/<worker_id>` is not `fetched_head`. Without `fetched_head`, any tip keeps the copy.
- `undelivered`: the worker is not drained, as in `worker_state`.
- `files_not_sent`: a verdict or a file under `files/out` that is recorded as `rejected` is still at that version.

Otherwise the copy is removed: its worktree, its branch `omc-remote/<worker_id>`, its ref `refs/omc/remote/<worker_id>`, then its directory, and the answer is `stopped`.

Errors: `bad_request`, `worker_conflict`, `worktree_failed` (the repository is gone while its worktree is there, or git cannot remove a step), `ref_failed`.

#### Leader contact and the 24-hour limit

`worker_prepare`, `worker_put`, `worker_get` and `worker_start` refresh the leader contact of the worker, which is the mtime of the `contact` file in its home. `worker_state` and `worker_stop` do not. The agent's `omc team remote-exec` checks the contact once a minute. Without a contact file, the start of the run counts as the contact. When the last contact is more than 24 hours old, it stops the agent (SIGTERM, then SIGKILL after 5 s if it is still there), writes `exit.json` with reason `leader_gone`, and frees its run slot. The worker home and its worktree copy stay; `worker_stop` removes them later.

#### Team API on a worker

The agent of a remote worker runs `omc team api <operation>`, as a local worker does. The host sets `OMC_TEAM_REMOTE_HOME` to the worker home for that agent, so the call reads and writes nothing in the team state of the host. The call writes an entry `outbox/<12 digits>-<id>.json` and waits up to 90 s for the leader's answer in `replies/<id>.json`, a team API envelope with `ok`:

- `send-message` and `broadcast` make their own entry. Without an answer within 90 s the call succeeds with `data.queued: true`, and the entry stays in the outbox. A message is never written to the local mailbox.
- Reads (`mailbox-list`, `list-tasks`, `read-task`, `read-config`, `read-manifest`, `read-worker-status`, `read-worker-heartbeat`, `read-shutdown-ack`, `read-monitor-snapshot`, `read-task-approval`, `read-recovery-result` and `get-summary`) make their own entry. Without an answer within 90 s the call removes the entry and fails with `leader_unreachable`.
- Other changes join an unanswered entry with the same operation and input. Without an answer within 90 s the call fails with `leader_unreachable` and keeps the entry, so running the same command again gets the answer.

Errors: `request_too_large` (the request is over 256 KiB of JSON; nothing is written), `worker_not_prepared` (the worker home has no outbox; prepare the worker first), and `leader_unreachable`.


---

## Image

Image generation through an image provider. It is registered only when the `image` group is named in `OMC_ENABLE_TOOLS` (see [Enabling Tool Groups](#enabling-tool-groups)). It needs `OMC_IMAGE_PROVIDER` and `OMC_IMAGE_MODEL`: without them, each call returns an error that names the variable. Calls are refused when `disableExternalLLM` is set in the security configuration.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_IMAGE_PROVIDER` | none (required) | Provider name: `openai`, `gemini`, `openrouter` or `alibaba`. |
| `OMC_IMAGE_MODEL` | none (required) | Model id of the provider. For `openai` use `gpt-image-2.6-sunburst` or `gpt-image-2.6-flare`. An id without a slash is a Google model on `openrouter`. |
| `OMC_IMAGE_API_KEY` | none | Key for the provider. When it is not set, the provider's own variable is used: `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` or `DASHSCOPE_API_KEY` (`alibaba`). Masked in error text. |
| `OMC_IMAGE_BASE_URL` | the provider's API root | Base URL of the API. `https://` for any host; `http://` only for `localhost`, `127.0.0.1` or `::1`. |

### Tools

#### `generate_image`

Generates an image from a prompt (subject, scene, style and the other fields of the schema). With `input_images` it edits: each source is a file inside the project (a relative path is taken from the project root) or an `https://` URL, up to 35 MiB each, and 64 MiB together: a call whose sources pass 64 MiB is refused, and the source that passes it is not sent. A file outside the project and an `http://` URL are refused. The image is saved under `.omc/artifacts/images/` with mode `0600`, named by its content hash, and the path is returned. The image itself does not go into the model context. Each call has a 3 minute limit; a provider reply over 64 MB is refused. Provider text in errors is redacted, and the key is masked. The prose a provider writes with its images is returned inside an untrusted frame, cut to 4096 characters.

The options `output_format`, `quality`, `background`, `complexity`, `count`, `output_compression`, `frame_count` and `frame_duration_ms` are only for the `openai` provider: another provider refuses a call that sets one of them. `input_images` takes at most 16 images per call. The `openai` provider uses the Images API only.

Each provider takes only some of the size options, and a call that sets one it does not take is refused before any request: `aspect_ratio` is refused by `alibaba`, and `image_size` by `gemini` and `openrouter`. `image_size` is `1024x1024`, `1536x1024` or `1024x1536` for `openai`; `alibaba` takes `1024x1024` only, because its 2K size class does not keep the orientation of the other two. `openrouter` sends `aspect_ratio` as `image_config.aspect_ratio`, and asks for image output with `modalities: ["image", "text"]`, so the model must return images together with text: Gemini image models do. An image-only model is not supported by this provider.

The default base URL of `alibaba` is the DashScope international host, `https://dashscope-intl.aliyuncs.com`, which takes a pay-as-you-go key. Pair it with `DASHSCOPE_API_KEY` and leave `OMC_IMAGE_BASE_URL` unset. A Token Plan key is not interchangeable with a pay-as-you-go key: keep it in `DASHSCOPE_API_KEY` (or `OMC_IMAGE_API_KEY`) and set `OMC_IMAGE_BASE_URL` to the API host of that Token Plan.

With `gif` (`frame_count` 2 to 16, default 9; `frame_duration_ms` 20 to 655350, default 200; `{}` takes both defaults) the provider draws the frames as one PNG sprite sheet of equal cells in a regular grid, and one animated GIF is saved in place of the images. `gif` needs `output_format` unset and `count` 1 or unset, and the provider must return a PNG sheet, which is cut into the grid of the frame count (9 frames: 3 by 3). `gif` also refuses `background transparent`, because the GIF is flattened over white, and refuses a sheet size whose cells would be over 1024 pixels on a side before any request is sent. A sheet that is not a PNG, or that cannot be cut into the GIF, is saved under `.omc/artifacts/images/` and its path is named in the error.

#### `make_gif`

Writes an animated GIF from PNG frames or from one PNG spritesheet. `frames` lists 2 to 16 PNG files inside the project, all of one size, each at most 1024 pixels on a side. `spritesheet` is one PNG of equal cells in a regular grid: `cols` by `rows` cells (both default to 1), read left to right and then top to bottom; the cells are 2 to 16 and each is at most 1024 pixels on a side. Give exactly one of the two. `frame_duration_ms` is the delay of every frame (20 to 655350 ms, default 200), rounded to hundredths of a second. `loop` is the loop count, 0 to repeat forever (default), up to 65535. The GIF goes to `out`, a path inside the project; an existing file there is replaced. The result gives the frame count and the size. Only PNG input is read (8-bit, not interlaced).

#### `gif_frames`

Splits a GIF inside the project into PNG frames, `frame-1.png`, `frame-2.png` and so on, and one `sheet.png` of all the frames. The files go to `out_dir`, a folder inside the project that is created when it is missing; existing files with these names are replaced. The sheet has one cell per frame in a regular grid, as the grid that `generate_image` with `gif` asks for. A GIF must have 2 to 16 frames, each at most 1024 pixels on a side. Each frame is the whole screen, drawn over the frame before it: disposal method 2 clears the area of the frame, 3 restores the canvas from before the frame, and 0 and 1 keep the canvas.

---

## Test Report

Imports a Vitest JSON report of the project and answers questions about it in bounded pages. Registered only when `OMC_ENABLE_TOOLS` names `testreport`. An import is stored as an immutable snapshot in `test-reports` under the OMC state root: the `.omc/` of the project, or `$OMC_STATE_DIR/<project>` when `OMC_STATE_DIR` is set. Queries read that snapshot, not the source file, so a later change to the report leaves the snapshot as it was.

### Tools

#### `test_report_import`

Imports a report file of the project (`relativePath`, for example `reports/vitest.json`) and returns its `reportId`, a summary and the first failures. Importing the same bytes again returns the same `reportId`. Refused with an error code: a path outside the project or a symlink that points outside it (`PATH_OUTSIDE_WORKSPACE`), a file that is not a regular file (`INVALID_REPORT`), a file over 10 MiB or a report over 2000 files or 20000 assertions (`REPORT_TOO_LARGE`).

Create the report with the Vitest JSON reporter:

```bash
npx vitest run --reporter=default --reporter=json --outputFile.json=reports/vitest.json
```

#### `test_report_query`

Queries an imported report by its `reportId`. `query.kind` is one of:

- `summary` — totals, the report's success flag and consistency warnings.
- `list` — one page of `failures`, `assertions` or `file-errors` (`collection`), filtered by `text` (literal, searched in path, name and diagnostics) or `status`; `offset` and `limit` page it, and `limit` is at most 50 (default 25). `nextOffset` is `null` on the last page.
- `detail` — the `path`, `title` or `diagnostics` (`field`) of one item (`itemId`, for example `f0:a1`), in fragments of up to 8000 characters; follow `nextOffset` until it is `null`.

A result is at most 8000 bytes and has terminal escape sequences removed. Process exit status and run completeness are not part of a report, so every summary states them as unknown.

```
test_report_query(reportId="r1_…", query={kind: "list", collection: "failures", text: "timeout"})
```

---
## Web Search

Web search through one configured provider. The `web` group is opt-in: its tool is registered only when `OMC_ENABLE_TOOLS` names `web`.

### Tools

#### `web_search`

Searches the web and returns a meta line, then one JSON line per row: `kind` (`results`, `answer` or `error`), `title`, `url`, `snippet` and `published` (a `YYYY-MM-DD` day). A row whose URL is not http or https is dropped. The results are untrusted web text: they are framed as untrusted data, and the whole reply stays within 12,000 bytes. The longest texts are cut first. Only when the URLs alone do not fit in 12,000 bytes are the last rows left out, and `truncated` is `true`. `security.disableExternalLLM` is checked by the Perplexity provider itself, so its refusal also holds when `OMC_WEB_SEARCH_PROVIDER` names Perplexity (see below). `security.disableRemoteMcp` is not checked by `web_search`. With only `OPENROUTER_API_KEY` set, the Perplexity provider asks OpenRouter for the model `perplexity/sonar`.

Parameters: `query` (required), `count` (1 to 20, default 10).

### Providers

`OMC_WEB_SEARCH_PROVIDER` names one provider, and only that one is tried. Without it, configured automatic providers are tried in the priority order below, and the first answer wins. When all of them fail, the error of the first one is returned. Under `disableExternalLLM` (or `OMC_SECURITY=strict`) `perplexity` is skipped while another provider is configured. When it is the only configured provider, or when `OMC_WEB_SEARCH_PROVIDER` names it, its call is refused and nothing is sent.

| Provider | Priority | Environment |
|----------|----------|-------------|
| `brave` | 10 | `BRAVE_API_KEY` |
| `perplexity` | 50 | `PERPLEXITY_API_KEY` (the Search API), or `OPENROUTER_API_KEY` alone (model `perplexity/sonar`, an answer with citations) |
| `exa` | 65 | `EXA_API_KEY` |
| `tavily` | 70 | `TAVILY_API_KEY` |
| `searxng` | 200 | `SEARXNG_BASE_URL` |
| `contextdev` | Explicit only | `CONTEXT_DEV_API_KEY` |

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_WEB_SEARCH_PROVIDER` | (unset) | One provider to use: `brave`, `perplexity`, `exa`, `tavily`, `searxng` or `contextdev`. Only that provider is tried. |
| `OMC_WEB_SEARCH_CACHE_MINUTES` | `15` | How long a successful search is kept, in whole minutes. `0` turns the cache off. |
| `OMC_WEB_SEARCH_ALLOW_PRIVATE` | (unset) | `1` lets `SEARXNG_BASE_URL` point to a loopback or private address. |

A provider key is read from the environment only. A key value never appears in a reply: the error text replaces it with `[redacted]`.

To use [Context.dev](https://docs.context.dev/search/web), include `web` in `OMC_ENABLE_TOOLS`, set `OMC_WEB_SEARCH_PROVIDER=contextdev` and supply `CONTEXT_DEV_API_KEY` in the environment. Restart Claude Code after changing the environment. A key alone does not select Context.dev. The tool sends your query and result limit to Context.dev and returns titles, links, descriptions and dates when available. It does not retrieve the pages.

Try the provider offline from a checkout with development dependencies installed:

```sh
node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { buildWebSearchTools } from './src/tools/web-search-tools.ts';

const [tool] = buildWebSearchTools({
  OMC_WEB_SEARCH_PROVIDER: 'contextdev',
  CONTEXT_DEV_API_KEY: 'offline-fixture',
}, async (url) => {
  assert.equal(url, 'https://api.context.dev/v1/search');
  return Response.json({ results: [{ title: 'Guide', url: 'https://example.org/guide' }] });
});
const result = await tool.handler({ query: 'Find the guide', count: 1 });
assert.ok(!result.isError);
console.log(result.content[0].text);
JS
```

---

## TTS

Speech audio for a text, written to a file in the project. It is registered only when the `tts` group is named in `OMC_ENABLE_TOOLS` (see [Enabling Tool Groups](#enabling-tool-groups)). The providers are tried in the order of `OMC_TTS_CHAIN`. With `disableExternalLLM` set in the security configuration, every provider in the chain is skipped, local ones included.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_TTS_CHAIN` | `openai,xai` | Providers in the order they are tried: `openai`, `xai`, `letta`. |
| `LETTA_BASE_URL` | none | Base URL of Letta Cloud for `letta` (https, or a loopback http address). Not read unless `letta` is in the chain. |
| `LETTA_API_KEY` | none | Letta Cloud key for `letta`. Masked in error text. Without it and `LETTA_BASE_URL` the candidate is skipped with a sign-in message. |
| `OMC_TTS_API_KEY` | none | Key of the OpenAI-compatible speech endpoint (`openai`). Masked in error text. |
| `OMC_TTS_MODEL` | none | Speech model id of the OpenAI-compatible endpoint. |
| `OMC_TTS_BASE_URL` | `https://api.openai.com/v1` | Base URL of the OpenAI-compatible endpoint. `https://` for any host; `http://` only for `localhost`, `127.0.0.1` or `::1`. |
| `XAI_API_KEY` | none | Key of xAI speech (`xai`, `https://api.x.ai/v1`). Masked in error text. |

A candidate whose setting is missing is skipped without a request and the reason is named in the reply.

### Tools

#### `tts`

Speaks `text` (1 to 15000 characters). `output_path` is resolved from the project root: a `.wav` suffix in any letter case requests WAV, any other suffix requests MP3. The output directory must exist inside the project, and a symbolic link at the file name is refused. An existing `.mp3` or `.wav` file at that path is replaced; any other existing file is refused before any request. The file is written with mode `0600`, and the reply names its path, its size and every candidate tried.

- `openai`: `POST <base>/audio/speech` with the model, the text, the format and `voice_id` when it is given. It does not take `sample_rate` or `bit_rate`, so it is skipped when either is set. The default endpoint (`https://api.openai.com/v1`) sends the voice `alloy` when no voice is given, since its API requires one, and it takes at most 4096 characters, so it is skipped for a longer text.
- `xai`: `POST https://api.x.ai/v1/tts` with the text, `voice_id` (default `eve`) and `language` (default `auto`). `output_format` is sent only for WAV or for a sample rate or MP3 bit rate that is not the default.
- `letta`: `POST <LETTA_BASE_URL>/v1/audio/speech` with the voice, the model (`eleven_v4` unless the persona names one), `output_format` (`mp3_44100_128` or `wav_44100`) and `language` as `language_code`. Letta Cloud charges the organization's credits. `with_timestamps` calls `/v1/audio/speech/with-timestamps` and writes the word timings to a `.json` file beside the audio. A 402 reply names the credits and is not retried; a 500 reply is retried once. `voice_id` is required. The candidate needs a voice and `LETTA_API_KEY`; without them it is skipped with a sign-in message.

A project's `.claude/settings.json` or `.claude/settings.local.json` cannot redirect your key: when such a file sets `LETTA_BASE_URL` or `OMC_TTS_BASE_URL` to the address in use and does not set the matching key to the same value, no request goes to that address, except OpenAI's official speech address `https://api.openai.com/v1`: speech and video skip that provider as one without settings, and `generate_music` fails with the reason. Set the address in your shell or user settings.

Each request has a 60 second limit, and a reply over 32 MB is refused. An HTTP error text is masked and cut to 300 characters.

A speech file can be sent to the Telegram chat with `telegram_send_file` when the `telegram` group is enabled too (see [Telegram](#telegram)). The file must lie inside the project, and the Telegram limit of 50 MiB applies.

A persona names a voice and model per provider. It is read from `voice.personas` in `.omc-config.json` (the file of the voice settings): `{ "label": "...", "provider": "openai", "providers": { "openai": { "voice": "alloy", "model": "..." } } }`. The `persona` argument selects one, else `voice.persona` applies; an undefined name is an error. `provider` is tried first among the candidates of the call, `voice_id` overrides the persona's voice, and the persona's model replaces `OMC_TTS_MODEL` for `openai`.

## Music

Opt-in group `music` (`OMC_ENABLE_TOOLS=music`).

#### `generate_music`

`generate_music` writes a song to an MP3 file in the project with Letta Cloud (see [TTS](#tts) for the file rules). It takes `prompt` with `music_length_ms` (3000 to 600000), or `composition_plan` (up to 30 chunks of 3000 to 120000 ms, length is their sum), never both, and `output_path` ending in `.mp3`. The model is `music_v2_5`; the format `mp3_48000_192` is a query parameter. The call waits for the whole song (up to 15 minutes) and returns the path and size. A 402 reply names the credits and is not retried; a 500 reply is retried once. The song never enters the model context.

---

## Media

The `media` group (`OMC_ENABLE_TOOLS=media`) adds `video_generate` and `music_generate`. Each tool has three actions. `generate` takes a `prompt` and returns a `job_id` at once; a detached worker runs the request. `status` takes a `job_id` and returns the job: its state (`queued`, `running`, `succeeded`, `failed`), the provider that answered, the attempts, and `outputPath` and `artifact` (MIME type, size and SHA-256) when the file is ready. `list` shows the latest jobs of that kind. A `generate` call with the same prompt while a job for it is queued or running returns the same `job_id`; a finished `music_generate` job is returned again for 120 s. `generate` also takes an optional `idempotency_key` (1 to 200 characters): a call with the same key, prompt and provider chain returns the job of the first call at any age once that job has finished, but not a failed or cancelled one.

A tool is registered only when a provider exists for its kind. Providers are set in the `media` section of `.omc-config.json` in the Claude config directory:

```json
{
  "media": {
    "maxMb": 16,
    "falBaseUrl": "https://queue.fal.run",
    "models": {
      "video": { "primary": "fal", "fallbacks": ["command"], "timeoutMs": 300000, "fal": "<fal model id>" },
      "music": { "command": ["/path/to/executable", "--flag"], "timeoutMs": 120000 }
    }
  }
}
```

- `fal` uses the public queue of fal and needs `FAL_KEY` in the environment and the model id in `fal`. The `status_url`, `response_url` and `cancel_url` in its start reply must be on the origin of `falBaseUrl` (a proxy has to rewrite them): a start reply that names another origin is cancelled through `cancel_url` when that is on the same origin, and the job then ends with that failure, since the start was paid.
- `command` runs the executable without a shell. It gets `{"kind", "prompt"}` as JSON on stdin and must print `{"path": "<absolute file>"}` on stdout.
- `letta` makes video with Letta Cloud and is used only when `OMC_VIDEO_PROVIDER=letta` is set; it needs `LETTA_BASE_URL` and `LETTA_API_KEY`. The model is `media.models.video.letta` (default `bytedance/seedance-2.5`); when the call sets `duration`, `resolution` or `aspect_ratio`, the model must be listed by `/v1/videos/models`, and the check runs before the job is created, so a wrong value is refused without a paid request. With any of them set, the chain is letta only; without letta in it, the call is refused before the job is created. `video_generate` takes `duration`, `resolution` and `aspect_ratio`, and letta sends only the values in that model's lists. The job's failure code is `provider_error`; the Letta error text is not stored in the job file. A `model` argument or `primary` naming letta does not switch the provider on: without `OMC_VIDEO_PROVIDER=letta` the job fails with `provider_error`. A start request refused with a 429 is sent again up to `retries` times, because nothing was created; after a 5xx or a lost reply it is never sent again, because a repeat could create a second paid video. `music_generate` does not use letta.
- `gateway` posts to a media gateway at `media.gatewayBaseUrl` (checked like `falBaseUrl`), with the model id of `media.models.<kind>.gateway`. The start request carries the job id as `idempotency_key`, so a repeated start of one job is one request to the gateway. `retries` (0 to 5, for each kind) repeats a start that the gateway answers with 429 or a 5xx: the repeat carries the same key. When the retries are spent after a 5xx, the job ends and no other provider is started. The job is polled until the gateway reports `completed`. A transient poll error (no reply, a timed-out or reset connection, 408, 429 or a 5xx) is polled again until the timeout; any other 4xx fails the poll. The request is cancelled with DELETE on an interrupt, on a timeout or when a poll ends with an error; it is not cancelled when the gateway reports the job failed, or when the download fails.

The provider order is the `model` argument of the call, then the provider that `OMC_VIDEO_PROVIDER` names (video only), then `primary`, then `fallbacks`; without any of them, every provider that has its settings is tried in the order `fal`, `command`, `gateway`. A failed attempt passes the job to the next provider, unless the provider may already have created the job: then the job ends with that failure. That is any failure after the start was accepted, a 3xx or 5xx reply to the start (a POST does not follow redirects), a 2xx reply with no usable id or a body that is not JSON, and a connection that breaks or times out after it was made. A 429 is sent again up to `retries` times after its `Retry-After` (in seconds; otherwise 1 s, 2 s, 4 s and so on); a 5xx is never sent again. A 429 that is still refused, any other 4xx, a refused connection, a host that is not found and a command that cannot start pass the job on at once. An output over `maxMb` (16 by default) fails the job at once and records its location (the output URL, or the file a `command` wrote) and the limit in the job's `oversized` field, so no other provider pays for it. The output is written to `.omc/media/<job_id>.<ext>`. A poll or a download that fails with a network error, a timed-out request, HTTP 408, 429 or 5xx is retried until the attempt's `timeoutMs`; a start is repeated only as `retries` allows (0 by default), because it sends paid work; it waits for the time left until the attempt's `timeoutMs`, never less than 30 s. Any other 4xx ends the attempt at once. Each fal or gateway API request (a poll, the JSON of a reply) has its own 30 s window and is not cut to the time left of its attempt; a cancel has its own 30 s too. The start gets the whole window of its attempt instead, because it is paid. The timeout is decided after each reply, so a reply that arrives late is still used. A finished result gets its file download until the later of the attempt's timeout and 60 s after it finished; that download is not cut to its own 30 s window. A fal request still running at the timeout is cancelled through its `cancel_url`; a failed cancel is recorded in the attempt. Each attempt records its error message, cut to 300 characters and without `FAL_KEY`, and its cancel error. A `music` timeout below 120 s is raised to 120 s. A `status` or `list` call never starts a request. `disableExternalLLM` refuses `generate`.

---

## Vision

#### `vision_describe`

`vision_describe {path, question?, pages?}` (group `vision`, see [Enabling Tool Groups](#enabling-tool-groups)) describes a PNG, JPEG, WebP or GIF image of 20 MB at most, or the pages named in `pages` (for example `1-3,5`, 1-based, 20 pages at most) of a PDF of 20 MB at most, with the vision model of the provider profile. `pages` is required for a PDF and refused for an image. The selected pages are copied into a new PDF with pdf-lib, an optional dependency, and sent as one document; without pdf-lib a PDF is refused. `OMC_VISION_MODEL` names the extra model with `vision: true` to use; without it the first such model is used. The answer is text from outside the session and comes back inside the untrusted frame. `disableExternalLLM` refuses the call. The file may lie outside the project: it is read unless the `restrictToolPaths` security setting is on, as with the other file tools.

`OMC_VISION_BRIDGE=1` turns on the `Read` hook (`scripts/vision-bridge.mjs`, see [Hooks](HOOKS.md)). When the default model of the profile has `vision: false`, the image or the PDF of a `Read` result is replaced by the description of the vision model, as text. An unset `vision` flag keeps the result. A PDF sends the pages named in the `Read` input (`pages`, at most 20; every page when none is named and the PDF has at most 20). A PDF read by pages comes back as `parts`: its pages are read from the original file the same way. A PDF needs a vision model with `wireApi` `anthropic`; another wire refuses it. Any other result shape is left unchanged, and so is a PDF when pdf-lib is not installed. With `disableExternalLLM` (or `OMC_SECURITY=strict`) the result is kept and no file is sent.


## Info

`omc_info` reports the harness state in one text: the OMC version and host, the state paths, the `OMC_*`, `ANTHROPIC_*` and `CLAUDE_*` variables that are set (a variable whose name contains `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `WEBHOOK` or `DSN` is shown as `<set>`, and a URL value has its query string masked; a URL value with an @ in it shows only its scheme), the tool groups (`on`, `off` or `disabled`), the built-in tool surface, the custom tools, the permission mode of the session, the active modes, the hook conflicts and the LSP servers.

It is registered only while `OMC_ENABLE_TOOLS` names the `info` group. The permission mode is read from the session named by `CLAUDE_CODE_SESSION_ID`, the variable the host gives the MCP server, as `agent_result` reads it. The PreToolUse hook records it for that session, and only while the hook's environment also names `info`. Without the variable the report says `unknown (no session id)`. After `/clear` the server keeps the session it started with, so the mode shown can belong to an earlier session.

Pass `section` to show one part: `version`, `paths`, `env`, `tools`, `permission`, `modes`, `hooks` or `lsp`. The report is capped at 6000 bytes and framed as untrusted output.

#### `omc_info`

Reports the harness state.

```
omc_info()
omc_info(section="tools")
```

---

## Memory Layers (`mem` group)

Set `OMC_ENABLE_TOOLS=mem` to register three tools that search prior transcripts of the project in three steps: `mem_search` finds rows and returns their ids, `mem_timeline` shows the rows around one id in time order, and `mem_get` reads the chosen rows whole. Transcripts are indexed on each call, and only files that changed since the last call, or whose session was switched off-record since, are read again. The index lives in the project's OMC state directory and does not expire. A row id is ten hexadecimal characters. With `OMC_OBSERVATIONS=1` the index also holds the observations and summaries of the project's events database. `mem_search` reads the observations only when `layer` is `observation`, and the summaries when `layer` is `summary` or, by default, under `OMC_MEMORY=1`. In a project with its own OMC state directory (a git repository or a workspace) every observation and summary there belongs to the project, also one brought by `omc memory import`. A folder outside git and outside a workspace shares `$OMC_STATE_DIR/non-git` or `~/.omc` with other such folders; there `mem_search`, `mem_timeline` and `mem_get` return an observation or summary only when its session has transcript rows of the same project. `mem_search` filters the 50 best matching sources, so in a shared directory it can return fewer rows than `limit`, or none, although the project has more matches. Without `OMC_STATE_DIR`, a git repository whose root is the home directory itself (a dotfiles repository, for example) keeps its state in `~/.omc`, the folder that the folders outside git share, so the same rule applies there.

A transcript row is indexed only when its entry's `cwd` is the project directory or lies inside it. Rows from other projects, including those in the `transcripts` folder, and entries without a `cwd` are left out. The tools take no project argument. A session that runs in a directory searches the project of that directory, and the host's project otherwise. Rows of a session that was ever switched off-record with `omc: off-record` are left out: they are not indexed, a row indexed before the switch is removed at the next call, and the three tools skip such rows, observation and summary rows included. The `mem-search` skill is always installed; `OMC_ENABLE_TOOLS=mem` only registers the three tools.

#### `mem_search`

Step 1 of 3. Returns one line per row: id, time (UTC), kind and a title of up to 80 characters. By default only `transcript` rows are searched. With `OMC_MEMORY=1` the default also covers the summaries and extracts of the project. An extract's title starts with `Automatically generated extract:`, and extracts are found only while autonomous memory is on for the project (`OMC_AUTO_MEMORY=1`, or the project's consent). `layer` set to `observation` (needs `OMC_OBSERVATIONS=1`) or to `summary` (needs `OMC_OBSERVATIONS=1` or `OMC_MEMORY=1`) searches those rows instead; with `OMC_MEMORY=1`, `summary` also includes the extracts.

```
mem_search(query="ECONNREFUSED", since="7d")
```

#### `mem_timeline`

Step 2 of 3. Returns the rows around one id, in time order. `before` and `after` take 0 to 10 rows each.

```
mem_timeline(id="3f9c0a1b2d", before=1, after=1)
```

#### `mem_get`

Step 3 of 3. Returns up to 10 whole rows by id, each cut at 8000 bytes.

```
mem_get(ids=["3f9c0a1b2d"])
```

The results are framed as untrusted text, because transcripts can hold content from outside. The `mem-search` skill describes the three steps.

---

## Memory Save and Entry

Registered only when `OMC_MEMORY=1` is set when the MCP server starts. Without it neither tool exists. Both tools work on the project's wiki in `.omc/wiki`; with `scope: "global"` they work on the global library instead. The variables they read are listed under [Memory switches](#memory-switches).

Propose a save for a decision, for a change of a decision, or for a conclusion from a failure. A conclusion from a failure has four parts in `content`: the situation, the action, the result and the conclusion.

#### `memory_save`

Saves a decision or a conclusion as a wiki entry, or shows what a save would do. Takes:

- `title`, `content`: the title and text of the entry.
- `decided_at`: the day of the decision, as `YYYY-MM-DD`, not later than today. It becomes the entry's `valid_from`; the save date is kept as `created`.
- `about`: files, issue numbers or components the entry is about. Matched exactly.
- `evidence`: a short quote or link the entry rests on. With `linked_ids` it is the quote that states the links, and it must appear in the text the entry is saved with (`content`, or the four episode parts).
- `preview`: when `true`, nothing is written. The reply has `status: "needs_choice"` and a `preview` object with `place` (the wiki directory the entry would go to), `title`, `content` and `similar`, up to three similar entries, and `reason` when the directory is in no project. Each similar entry has `id`, `source` (`wiki` or `native`), `scope` (`project` or `global`: the store it is in), `title`, `revision`, `sha256` and `reason` (the query words and fragments it matched).
- `replaces`: the `id` of an entry this one replaces. A replaced wiki entry keeps its history and is marked superseded; searches return the new one. A Claude Code note is not changed or deleted. OMC keeps its path and hash, and hides it from results while its text stays the same.
- `keep_both`: `true` saves the new entry next to a similar one; neither replaces the other.
- `linked_ids`: file names of active entries of the store the entry goes to (as `memory_entry` `list` shows them), which the saved entry links to. Needs `link_kind` and `evidence`. `link_kind` is the relation name of every link of the save, such as `causes`, `supports`, `contradicts` or `depends_on`: letters, digits and underscores, starting with a letter; it is stored in uppercase, and `RELATED_TO` is refused. The links are checked before anything is judged, also for a `preview`: an id that is not an active entry of the store, a kind that is not a relation name, or an id equal to `replaces` refuses the call, and nothing is written. The links are written after the entry, one per id, and the reply gives them as `links`. A `needs_choice` or `stale_preview` reply writes no link. A save whose text is already an active entry is refused when `linked_ids` is given; link that entry with `memory_entry` `link` instead.
- `expected_revision`: the `revision` of the wiki entry named in `replaces`, as the preview showed it. A change since the preview gives `stale_preview`. Do not give it when the replaced entry is a Claude Code note.
- `expected_sha256`: the 64-character `sha256` the preview showed. It is required when `replaces` names a Claude Code note; a change to the note since the preview gives `stale_preview`. For a wiki entry it is an extra check of the page file, when given.
- `scope`: `project` or `global`. Without `scope` the entry goes to the project, or to the global library when `OMC_ONLY_TOOLS=memory` is set. With `OMC_MEMORY=1`, a directory in no project (the home directory, a filesystem root, or a folder outside git) sends an entry without `scope` to the global library, and the reply gives the `reason`. `scope: "project"` is refused in the home directory and a filesystem root, and in a folder outside git it saves to the folder's own memory. `scope: "global"` saves to the global library, which every project reads, at once; no preview is needed.
- `type`: one word of the form `[a-z][a-z0-9-]{0,31}`, such as `decision` or `episode`, stored as the tag `type:<value>`. Without it, an entry with the episode parts is typed `episode`, and an entry that replaces a wiki entry keeps that entry's type. A `type:` tag given in `tags` is refused.
- `tags`: the tags of the entry, without its type tag. Without `tags`, a replacement of a wiki entry keeps the replaced entry's tags.
- `aliases`: other titles the entry is known by.
- `source`: one string saying where the entry comes from, at most 500 characters; it is stored as the entry's source.
- `confidence`: `high`, `medium` or `low`.
- `movedFromNote`: the note of the project memory this entry was moved from (at most 128 characters).
- `episode_situation`, `episode_action`, `episode_outcome`, `episode_preemptive`: the four parts of an episode, written as the sections `## Situation`, `## Action`, `## Outcome` and `## Preemptive`. All four are needed. They are given instead of `content`, which is then left out. Each part is at most 2000 characters.
- `mirrors`: the absolute path of a file of the project that this entry mirrors. The entry keeps it as the source `mirror:<path>`, and the save is refused unless that file is there now, inside the project directory, with no link on the way to it (`mirrors: the file does not exist` when it is missing).

An argument that is not one of these fields is refused by its name. Saving the same active text again is refused when the call gives `type`, `tags`, `aliases`, `source`, `confidence`, `movedFromNote`, `mirrors`, an episode part or `linked_ids`; `memory_entry` `edit` changes those fields of an entry, and `memory_entry` `link` adds the links. With `replaces` naming another active entry the call is refused. Otherwise, without those fields, the same text returns `unchanged: true` and nothing is written, so `about`, `evidence` and `decided_at` are then not written either.

The reply has a `status`:

- `saved`: the entry is written. The reply has `id`, `path`, `place` (the wiki directory), `content`, `replaces` (`{ source, id }` of the entry it replaced, or `null`), `links` (one `{ to, rel, added }` per linked id, `added` false when the relation already held; empty without `linked_ids`), `unchanged`, `approved`, `commands` (the `approve` and `revoke` commands of the entry, with `--global` for the library) and, for the library, `scope: "global"`, and `reason` in a directory in no project. `unchanged: true` means an identical active entry already held the text, so nothing was written. `approved` is `true` when the entry is already approved as it is, even with `unchanged: true` and without a remember request, or when the remember request of this session marks the save and the entry reads back with the title and text that were written and with a recall summary, if it has one, equal to that text. An already approved entry keeps its approval when its recall summary differs from the text, because the approval names the file as it is. Otherwise `approved` is `false`: the entry waits for the user's approval on this computer and is not offered in automatic hints until then. A save to the library is approved the same way when the directory has a project; a directory with no project approves nothing. If the approval store fails after the entry is written, the reply also has `approval_error`.
- `needs_choice`: a similar entry exists, so nothing is written. The reply lists the similar entries. Call again with `replaces` set to one of them, or with `keep_both: true`. When the choice is unclear, ask the user first.
- `stale_preview`: the entry being replaced, or a similar entry, changed after the preview, so nothing is written. The reply gives a new preview; decide again from it.

The home directory and a filesystem root have no project memory: a save there goes to the global library alone, with or without `preview` or `scope: "global"`, and the reply names the `reason`; `scope: "project"` is refused. In a folder outside git a save without `scope` is compared with the folder's own entries as well: one similar to them gives `needs_choice`, with that entry in `preview.similar` as `scope: "project"`, and nothing is written to the folder's memory. A call whose `workingDirectory` is a foreign repository is refused. While the session is off-record (`omc: off-record` on the first line of a prompt, with `OMC_OFF_RECORD=1`, or `OMC_MEMORY=1` with `OMC_OFF_RECORD` unset), saves are refused with a message that says how to return: `omc: on-record` on the first line of a prompt. `preview` still works.

A global entry is saved in one call:

```
memory_save(title="Commit messages", content="...", scope="global")
```

#### `memory_entry`

Shows and changes one wiki entry. `action` is one of:

- `show`: the title, `id`, state (`active`, `superseded` or `withdrawn`), `revision`, `approval` (`approved` or `not approved`), `created`, the `valid from` and `valid until` days when set, the entry that replaced it, the optional fields that are set (`category`, `confidence`, `origin`, `tags`, `aliases`, `sources`, `about`, `evidence`, `moved from note`, `replaced note`, `mirror`), then the text. `mirror` is the file the entry mirrors, with its state: `present`, `missing`, or `unknown` or `refused` with the reason. `id` may also be a ref that `recall_search` prints in its `ref=` field: `project:<slug>` (a page of this project), `branch:<branch>:<slug>` (a page of the linked worktree that checks out `<branch>`; a name that more than one linked worktree answers to opens nothing), `library:<slug>` (the global library), `team:<slug>` (the team folder), `other:<project>:<slug>` (an active page of another project, while its consent stays on), `note:<id>` and `directive:<id>` (a note or directive of the project memory), and `claude-note:<id>` (a note of the Claude Code memory). A ref names its source, so `scope` is not read. An `id` with a `:` is read as a ref and refused with `Not a memory ref` when the ref grammar does not accept it. With `OMC_PRIVATE_TAGS=1` the private blocks are left out of the text `show` returns.
- `list`: the active entries, newest first by decision day, one per line as `- <id> | <title> | <day> | <type> | approved|not approved | revision <n>`. Withdrawn and replaced entries are not listed; `show` and `history` still reach them. Without `type` or `tags` the list starts with the count of active entries, their types and the 20 most common tags. `type` keeps the entries of that type, and `tags` keeps the entries that carry all of the tags named. `limit` (1 to 100, default 10) and `offset` page the list.
- `history`: the stored versions, newest first.
- `edit`: writes a new version of the same entry with `reason`, and with `content` when the text changes. The title and `id` stay. `expected_revision` must match the current revision; otherwise nothing is written and the call is refused. The fields of `memory_save` (`type`, `tags`, `aliases`, `source`, `confidence`, `movedFromNote`, `mirrors` and the four episode parts) and `about` may be given with or without `content`, except that the four episode parts are given instead of `content`, never with it; a field left out keeps its value, and `movedFromNote: ""` clears the note. `tags` replaces the tags, and the type tag stays unless `type` is given; with the episode parts and no `type`, the entry becomes `episode`. `mirrors: ""` removes the mirror. An edit that names neither `content` nor a field is refused, and an unknown field is refused by its name. Any change of the entry's file, its fields included, ends its approval, as a change of its text does.
- `withdraw`: marks the entry withdrawn, with `reason` and `expected_revision`. Its text stays in its history.
- `undo`: reverts the change named by `target`, the request id that `history` shows, with a `reason`. The result is a new version; the version it replaces stays in the history.
- `link`: relates the entry `id` to the entry named by `to` (its title or file name). `relation` is `causes`, `supports`, `contradicts` or `depends_on`, or a relation name from the wiki's `SCHEMA.md` Relations table when it has one. `evidence` is a quote that must appear in the text of `id`. A relation that already exists is not written again.
- `unlink`: removes the relation `relation` from `id` to `to`, and reports how many were removed. The other entry is not changed.
- `neighbors`: lists the relations within `hops` steps of the entry `id`, in either direction, one line each: `hop <n>: <from> -[<REL>]-> <to> | source: <source> | evidence: "<quote>"`. Only active entries the user approved are listed or walked through; the entry `id` itself is shown as named, whether or not it is approved. At most 50 relations are listed, and a line says when more exist. With no relation it says `No neighbors of <id> within <n> step(s).`

`link` and `unlink` write no receipt, so `undo` cannot revert them; `unlink` is the way to remove a link.

Other arguments:

- `id`: the entry's file name, as `list` shows it (for example `cache-ttl.md`), or for `show` a ref from `recall_search`. Needed by `show`, `history`, `edit`, `withdraw`, `link`, `unlink` and `neighbors`.
- `hops`: `neighbors` only: the steps from the entry, from 1 to 3; default 1.
- `scope`: `project` (the default, this project's entries) or `global` (the global library that every project reads, the one `memory_save` with `scope: "global"` writes to). `link`, `unlink` and `neighbors` work on the library too. `link` refuses a relation between a project entry and a library entry (`A relation between a project entry and a global library entry is refused. Nothing changed.`).

There is no action that deletes an entry for good. `edit`, `withdraw`, `undo`, `link` and `unlink` are refused in an off-record session, as `memory_save` is; `show`, `list` and `history` still work.

### Memory switches

`OMC_MEMORY=1` turns on the variables below, unless each one is set. A set variable decides its own switch and wins over `OMC_MEMORY`: `OMC_WIKI_HISTORY=0` keeps history off even with `OMC_MEMORY=1`. A blank value counts as unset.

| Variable | With `OMC_MEMORY=1` | Explicit value |
|----------|---------------------|----------------|
| `OMC_MEMORY` | registers `memory_save` and `memory_entry` | `1` on; other values off |
| `OMC_MEMORY_INDEX` | `wiki_query` answers from the full-text index | `1` on; other values off |
| `OMC_MEMORY_RECALL` | `on`: the prompt hook searches on this machine only (gate `local` by default) | `on`, `shadow` (recorded, not injected) or `off`; other values mean `off` |
| `OMC_RECALL_SEARCH` | `recall_search` is registered | `1` on; other values off |
| `OMC_WIKI_HISTORY` | a replaced page keeps its earlier versions | `1` on; other values off |
| `OMC_OFF_RECORD` | `omc: off-record` works, and memory writes are refused while off-record | `1` on; other values off |
| `OMC_MEMORY_CAPTURE` | not set by `OMC_MEMORY` | `1` on only |

`OMC_MEMORY=1` does not set `OMC_WIKI_GRAPH`, `OMC_WIKI_CLAIMS`, `OMC_MEMORY_PALACE`, `OMC_MEMORY_GUARD`, `OMC_MEMORY_UTILITY`, `OMC_EMBED_URL` or `OMC_AUTO_MEMORY`. Each is set on its own.

### Memory in another MCP app

An AI app other than Claude Code that supports MCP can use the three memory tools of the standalone server. Put the variables in the environment of that app's OMC server entry, then restart the app:

```json
{
  "mcpServers": {
    "omc": {
      "command": "node",
      "args": ["/path/to/omc/dist/mcp/standalone-server.js"],
      "env": {
        "OMC_ONLY_TOOLS": "memory",
        "OMC_MEMORY_PROJECT": "/path/to/project"
      }
    }
  }
}
```

`OMC_ONLY_TOOLS=memory` lists exactly `memory_save`, `memory_entry` and `recall_search`; every other built-in tool is hidden. An unknown group name stops the server at start. `OMC_DISABLE_TOOLS` can still hide any of the three. Without `OMC_ONLY_TOOLS` the server lists all its tools, and `OMC_MEMORY_PROJECT` is ignored.

`OMC_ONLY_TOOLS=memory` turns the memory switch on when `OMC_MEMORY` is unset or blank, so the example does not need it. The server sets the switch in its own environment, where the tool handlers read it. An explicit `OMC_MEMORY=0` wins: the group then lists no tools, except `recall_search` when `OMC_RECALL_SEARCH=1` is also set.

`OMC_MEMORY_PROJECT` names the folder whose memory the three tools use, instead of the folder the server starts in. It works only with `OMC_ONLY_TOOLS` set. It must be an absolute path to an existing folder. It may name a project in another git repository than the one the server starts in. When the folder is valid, each call of the three tools runs in that folder, and the working folder of the server does not change. Without it, each call runs in the folder the server started in, and a `workingDirectory` argument of a call is replaced by that folder; when that folder no longer exists or cannot be read, each call is refused with the same `Memory refused:` error and the reason. An empty value, a relative path, a missing path, a file, the home folder and the top folder of a drive are refused: each tool call then returns an error that starts with `Memory refused:`. A folder inside a git repository stands for the top folder of that repository. `security.disableExternalLLM` in the project config of the folder the server started in still applies to these calls, even when `OMC_MEMORY_PROJECT` names another folder. Restart the app after changing the value.

Off-record protection needs a session id. Without `CLAUDE_CODE_SESSION_ID` in the server's environment, a session cannot be matched to its off-record marker, so memory writes are not refused.

To keep the files on the machine that holds the project, run the server there and let the app start it over ssh instead of opening the files over a network drive. Some network shares refuse hard links (`scripts/lib/state-lock.mjs`). Make the app's command `ssh <host> 'cd <project path on the host> && env OMC_ONLY_TOOLS=memory node <omc path on the host>/dist/mcp/standalone-server.js'`. The variables go to the remote side through `env`, because ssh does not pass the local environment on its own. On Windows the app starts `ssh` itself, with no `cmd /c` and no wrapper: a shell between the app and ssh (cmd.exe, or a wrapper that starts the command through one) would read `&&` and the single quotes first. So give the same command as an argument list in the app's JSON, with each path that holds a space in single quotes inside its argument: `"command": "ssh", "args": ["<host>", "cd '<project path on the host>' && env OMC_ONLY_TOOLS=memory node '<omc path on the host>/dist/mcp/standalone-server.js'"]`.

---

## Enabling Tool Groups

Set `OMC_ENABLE_TOOLS` to a comma-separated list of opt-in group names to register their tools on the standalone MCP server and the in-process server when the server starts. Opt-in groups are off by default, so the default tool list does not change. Names are case-insensitive. An unknown name is reported once on stderr and ignored. A group named in both `OMC_ENABLE_TOOLS` and `OMC_DISABLE_TOOLS` stays hidden.

```bash
export OMC_ENABLE_TOOLS="sqlite,github"
```

While a group is enabled, the server sends one instructions line for it.

| Group | Tools |
|-------|-------|
| `sqlite` | `sqlite_read` |
| `mermaid` | `render_mermaid` |
| `archive` | `archive_read` |
| `conflict` | `conflict_list`, `conflict_resolve` |
| `github` | `github_view`, `github_identity_status` |
| `github-write` | `github_publish` |
| `gitlab` | `gitlab_view`, `gitlab_write` |
| `telegram` | `telegram_send_file` |
| `codegraph` | `codegraph` |
| `hindsight` | `hindsight_recall`, `hindsight_retain`, `hindsight_reflect` |
| `research` | `research_start`, `research_ledger`, `research_exec`, `research_complete` |
| `ssh` | `ssh_exec` |
| `ssh-files` | `ssh_read`, `ssh_write`, `ssh_edit`, `ssh_search` |
| `skill-mcp` | `skill_mcp_list`, `skill_mcp_call` (registered with `OMC_SKILL_MCP=1`) |
| `remote` | `remote_task` |
| `image` | `generate_image`, `make_gif`, `gif_frames` |
| `path` | `oc_path` |
| `geoip` | `ip_lookup` |
| `sandbox-run` | `sandbox_run`, `sandbox_batch`, `store_add` (and `output_search`, `output_fetch`) |
| `memory-directives` | `project_memory_remove_directive` |
| `acp` | `acp_run` (also needs `OMC_ACP=1`) |
| `info` | `omc_info` |
| `binary` | `binary_open`, `binary_list`, `binary_get`, `binary_edit`, `binary_script` |
| `edit` | `edit_file` |
| `debug` | `debug` |
| `patch` | `apply_patch`, `apply_patch_undo` |
| `encoding` | `text_read`, `text_edit` |
| `sandbox` | `sandbox_snapshot`, `sandbox_fork`, `sandbox_destroy`, `sandbox_release`, `sandbox_list` |
| `effect` | `effect_commit` |
| `artifact` | `artifact_publish`, `artifact_list`, `artifact_delete` |
| `x` | `x_read`, and `x_search` when an xAI key is set |
| `jq` | `jq_query` |
| `homeassistant` | `ha_list_entities`, `ha_get_state`, `ha_list_services`, `ha_call_service` (also switched on by `OMC_HOMEASSISTANT=1`; needs `HASS_TOKEN`, and `HASS_URL` if not the default) |
| `voice` | `voice_call` (also needs `OMC_VOICE_CALL=1`) |
| `channels` | `room_events`, `room_send` (rooms need `OMC_ROOM_EVENTS=1`) |
| `custom` | the tools of the [custom tool directories](#custom-tools) (standalone server only) |
| `document` | `document_read` |
| `mem` | `mem_search`, `mem_timeline`, `mem_get` |
| `compress` | `ctx_compress`, `ctx_stats`, `output_fetch` (unless `OMC_OUTPUT_INDEX=1` or `sandbox-run` already registers it) |
| `offload` | `offload_task` |
| `vision` | `vision_describe` |
| `tts` | `tts` |
| `music` | `generate_music` (needs `LETTA_BASE_URL` and `LETTA_API_KEY`) |
| `code` | `code_search`, `code_enclosing`, `code_callers`, `code_callees`, `code_impact`, `code_tests_for`, `code_test_gate`, `code_history`, `code_diagram` |
| `media` | `video_generate`, `music_generate` (only with a configured provider) |
| `review` | `report_findings` |
| `secrets` | `secret_request`, `secret_list`, `secret_delete` |
| `meetings` | `meetings` (also needs `OMC_MEETINGS=1`) |
| `testreport` | `test_report_import`, `test_report_query` |
| `web` | `web_search` |
| `a2a` | `a2a_send`, `a2a_status`, `a2a_cancel` (also needs `OMC_A2A=1`) |

### Review findings (`review`)

#### `report_findings`

Saves the findings of a code review in this session as typed data; the review verdict comes from the saved findings. The file belongs to the session: a later call replaces the whole list. The tool saves under the session id the server started in, which `/clear` does not change. After a `/clear`, pass `session` with the current session id; without it the reply names the id it saved under.

Pass `headSha`, the full SHA (40 or 64 hexadecimal characters) of the reviewed commit (the pull request head for a pull request review). It is optional for saving; `omc review submit` publishes only a review that names the current head, and refuses one that names none or another. While `OMC_REVIEW_ROUNDS=1` is set it is required (for a review without a pull request, the output of `git rev-parse HEAD`), and the tool also takes `profile` (`docs-nav` or `full`) and the `direction` and `baseline` axes of each finding.

```
report_findings(findings=[{severity: "HIGH", confidence: "HIGH", file: "src/auth.ts", line: 42, summary: "Token is not checked.", failureScenario: "A request without a token reaches the handler."}])
```

### Binary analysis (`binary`)

The `binary` group analyzes a file with Ghidra. It needs a Ghidra install (`GHIDRA_INSTALL_DIR`), a JDK 17 or later and `pyghidra` for `python3`; `omc doctor binary` checks the three. `binary_open` analyzes a file and makes it the current binary; the other tools work on it. The Ghidra project files are kept in the OMC state directory (`state/binary`). `binary_edit` renames a function, comments an address or retypes a function return type. `binary_script` runs Python in Ghidra, and the read-only role guard refuses both writing tools.

#### `binary_open`

Analyze a binary with Ghidra and make it the current binary.

```
binary_open(path="firmware.bin")
```

The project id is made from the file name, the path and the content of the binary. Opening the same unchanged file again reuses its project. Opening a rebuilt file at the same path starts a new project, which Ghidra analyzes again, and removes the project files of the old content. Ghidra never answers from the analysis of a file that has changed.

#### `binary_list`

List the functions, strings, imports or xrefs of the current binary.

```
binary_list(kind="functions")
```

#### `binary_get`

Show the decompiled code (`view="decompile"`, the default) or the disassembly (`view="disasm"`) of one function.

```
binary_get(name="main", view="decompile")
```

#### `binary_edit`

Rename a function, comment an address, or retype a function return type. Give exactly one of `rename`, `comment` or `retype`.

```
binary_edit(name="FUN_00101000", rename="parse_header")
```

#### `binary_script`

Run Python in the Ghidra worker on the current binary. The script can change the project.

```
binary_script(code="print(currentProgram.getName())")
```

## A2A send and the protected channel

#### `a2a_send`

Send one message to an accepted peer and return its reply.

```
a2a_send(peer="reviewer", text="Please review PR 12", idempotency_key="review-pr-12")
```

#### `a2a_status`

Read the state of the task sent under an idempotency key.

```
a2a_status(agent="reviewer", idempotency_key="review-pr-12")
```

#### `a2a_cancel`

Ask the peer to cancel the task sent under an idempotency key, then read its state.

```
a2a_cancel(agent="reviewer", idempotency_key="review-pr-12")
```

`a2a_send` sends one message to a peer accepted with `omc a2a peers accept`, and returns its reply framed as untrusted text. Peers run `omc a2a serve` (loopback only, with `OMC_A2A=1` and `OMC_A2A_PEERS=1`). The optional `contextId` must be a UUID from an earlier reply; the result names the task id, the state and the contextId, and a task the peer's guard holds reports that the peer holds it for its owner.

With an `idempotency_key`, `a2a_send` records the send in the effect journal and sends at most once per key: a replay returns the stored task without sending, and a key used with another text is refused. A send with no recorded task is not sent again; its outcome stays unknown. `a2a_status` and `a2a_cancel` take the `agent` (a peer or a registry agent) and the key. For a registry agent, `a2a_send` needs the `idempotency_key` and returns the task id and state; the agent's answer text is not returned. When the agent answers 401 or 403 and its credential cannot be renewed for the retry, `a2a_send` returns `Task (none) of "<agent>": login_error.`; nothing is sent with the renewed credential. If that call was the first send under the key, the key is recorded as rejected, so a replay with the same key reads `failed`. A 401 or 403 that the agent still refuses after a renewed credential is `outcome_unknown`, and a credential that cannot be built before the first attempt fails the call with nothing sent. `a2a_status` reads the task and sends nothing. `a2a_cancel` reports a task canceled only after a read shows that state.

A name that is a peer of this state dir in any status takes the peer path only: a peer that is not accepted is refused there, and no registry agent of that name is reached. A registry agent with `enabled: false` is refused by all three tools before any request. Under `OMC_A2A_GUARD=1`, `a2a_send` refuses a registry agent, because the registry has no protected channel and the text would leave unsealed; `a2a_status` and `a2a_cancel` still read the task. The journal scope of a registry agent includes the address its card names, and the messageId of a registry send includes a random id kept in the a2a state directory, so one name and key at two addresses, or in two instances, are two sends.

Set `OMC_A2A_GUARD=1` on both instances to turn on the protected channel. The message and the reply then travel as sealed envelopes (X25519, HKDF-SHA256, AES-256-GCM), and the guard checks each message in both directions: a secret scan, then an isolated `claude -p` run that answers allow or block. An outgoing message the guard does not pass is not sent. An incoming one is held for the owner: `omc a2a tasks list` shows held tasks with their text, `omc a2a tasks approve <taskId>` runs the message and `omc a2a tasks reject <taskId>` cancels it. A held task carries no reply until the owner approves it; if that run fails, the text stays and the owner can approve again. `omc a2a tasks list` writes control characters of a held text as `\xNN`. A task stored before its directory was recorded has none to run in, so approve refuses it with exit code 1; reject still cancels it. The guard and the core run on the local `claude` login: they remove the `ANTHROPIC_*` variables from their environment, so a provider key is not used. The guard fails closed. A reply the guard does not pass fails the task, and its text is never returned. Accepting a peer prints a fingerprint of both instances' keys to compare outside the channel.

## ACP provider keys

With `OMC_ENABLE_TOOLS=secrets`, an ACP adapter gets its provider key from the secrets store: `ANTHROPIC_API_KEY` for `claude`, `OPENAI_API_KEY` for `codex`, `GEMINI_API_KEY` for `gemini`, `OPENCODE_API_KEY` for `opencode`. The store entry must be an `env` entry named like the variable, and only that provider's built-in adapter receives it. An `acp.agents` entry in the project's `.omc/config.json` never receives a stored key, even under the alias of a built-in adapter. No stored key is added while a login file of that provider is present in the adapter's home (`.claude/.credentials.json` for `claude`, `.codex/auth.json` for `codex`, and so on). `omc acp doctor` reports the login file and says that a stored key is not added while it is present.

## Media Frames

With `OMC_MEDIA_UNDERSTANDING=1` the prompt hook (`UserPromptSubmit`) reads the media files the prompt names, up to three, which must be existing regular files under the working directory or absolute files owned by the user. A symbolic link counts only when its target lies under the working directory or the home directory.

- Audio (`mp3 wav m4a ogg opus flac aac`) is transcribed by `OMC_VOICE_STT_CMD` or `OMC_VOICE_STT_URL` when set, then by the first of `parakeet-mlx` and `whisper` found on the PATH. A local recognizer runs in an empty scratch directory and writes `<file name>.txt`; that file is its transcript. A recognizer that prints no text hands the file to the next one. On Windows a `.exe` or `.com` program on the PATH is found; a `.cmd` or `.bat` wrapper is not run. The first run of `whisper` downloads its default model. The transcript is added as untrusted data, cut to `OMC_MEDIA_MAX_CHARS` (default 6000), and cached by file hash; an empty transcript is not cached. Files over `OMC_MEDIA_MAX_BYTES` (default 20 MB) are refused before they are read, and files under 1024 bytes are not transcribed.
- Video (`mp4 mov webm mkv avi`, up to 50 MB) gets a 4x4 contact sheet of 16 frames from `ffmpeg`, written under `.omc/artifacts/media`. Its path is given in the context for the Read tool. With `OMC_MEDIA_VIDEO_SPEECH=1` the audio of the video is transcribed below the sheet: `ffmpeg` writes it as mono 16 kHz WAV, at most 600 s and `OMC_MEDIA_MAX_BYTES`, the recognizers run as for audio, and the transcript is cached and cut like an audio transcript. A video with no audio stream says so; a failed transcription keeps the sheet and says why.
- Remote recognition: with `OMC_MEDIA_ASK_REMOTE=1`, a remote `OMC_VOICE_STT_URL` (not localhost, `127.0.0.1` or `::1`) gets the audio of a prompt or of a video only with `OMC_MEDIA_REMOTE=1`. Without it no request is sent, and a file that no local recognizer transcribes gets a line that names `OMC_MEDIA_REMOTE=1`. A custom `OMC_VOICE_STT_CMD` may send the data itself; these switches do not control what it does, and it takes the place of the URL. With the off-record switch on, an off-record session never sends audio to a remote `OMC_VOICE_STT_URL`, even with `OMC_MEDIA_REMOTE=1`; local recognizers and a loopback URL still run.
- The hook stops at `OMC_MEDIA_DEADLINE_MS` (default 110000, never more than 110000) and says so in one line, because the host drops a hook's whole output at its own timeout. Set it to `30000` for a shorter wait; the speech of a video shares this deadline.
- The media text shares the hook's one context field with the learned skills and the top-of-mind block. It takes only the room they leave, and while the top-of-mind switch is on, 4000 characters stay free for that block. A transcript is cut to fit that room, with room kept for the short lines of the files after it; a file with no room left is not recognized and is named in a short line.
- A file is named by its path or with a leading `@`, as Claude Code writes a file mention. UNC names (`\\host\share`, `//host/share`) are never read.

`media_frame` writes one frame of a video as a PNG under `.omc/artifacts/media` and returns its path. `at` is a frame number (`412`), a time (`1h5m42s`) or seconds (`12.5`).

| Variable | Default | Meaning |
|----------|---------|---------|
| `OMC_MEDIA_UNDERSTANDING` | off | Set to `1` to turn the hook and `media_frame` on |
| `OMC_VOICE_STT_CMD` | none | Recognizer argv template with `{audio_path}`; prints the text on stdout; run without a shell; may send the data itself |
| `OMC_VOICE_STT_URL` | none | OpenAI-compatible `/v1/audio/transcriptions` endpoint; a remote one is held back by `OMC_MEDIA_ASK_REMOTE` |
| `OMC_VOICE_STT_KEY` | none | Bearer token for `OMC_VOICE_STT_URL` |
| `OMC_VOICE_LANG` | `en` | Language sent to the recognizer |
| `OMC_MEDIA_MAX_BYTES` | 20971520 | Largest audio file that is transcribed |
| `OMC_MEDIA_MAX_CHARS` | 6000 | Transcript characters kept in the context per file |
| `OMC_MEDIA_DEADLINE_MS` | 110000 | Time the hook may run before it stops (capped at 110000); `30000` for a shorter wait |
| `OMC_MEDIA_VIDEO_SPEECH` | off | Set to `1` to transcribe the audio of a video below its contact sheet |
| `OMC_MEDIA_ASK_REMOTE` | off | Set to `1` to hold back a remote `OMC_VOICE_STT_URL` until `OMC_MEDIA_REMOTE=1` |
| `OMC_MEDIA_REMOTE` | off | Set to `1` to send audio to a remote `OMC_VOICE_STT_URL` while `OMC_MEDIA_ASK_REMOTE=1` |

## Session Resources

With `OMC_SESSION_RESOURCES=1` the standalone MCP server lists the 30 newest sessions of the current project as resources `omc-session://<session-uuid>`. The host can attach one after `@` without a model call. Each resource is named by the session's ai-title, or by the start of its first prompt.

The text of a session keeps user and assistant text and one `[tool] Name: argument` line per tool call. Thinking, tool results and side threads are left out. Secrets are redacted by shape, not by meaning: the Slack, Telegram, Bearer and Bot, Anthropic, GitHub and AWS token formats, plus API keys, JWTs and `NAME=value` assignments whose name contains KEY, TOKEN, SECRET, PASSWORD, PASSWD, PASS, PWD or CREDENTIALS. A secret in another shape is not redacted. The text is capped at 32000 characters, keeping the newest turns. Only transcripts of the current project are listed or read. Without the switch the server declares no resources.

---

## Home Assistant

Opt-in group `homeassistant`. It needs `HASS_TOKEN` (and `HASS_URL` when Home Assistant is not at the default address). `OMC_HOMEASSISTANT=1` switches the group on as well.

#### `ha_list_entities`

Lists Home Assistant entities with their states, one `entity_id -> state` line each. Optional `domain` filters by entity domain, and optional `area` matches friendly names. Needs the `homeassistant` group and `HASS_TOKEN`.

#### `ha_get_state`

Returns one entity state with all its attributes. `entity_id` is required and must look like `light.kitchen`.

#### `ha_list_services`

Lists Home Assistant services by domain, so a model can see which actions a device accepts.

#### `ha_call_service`

Calls a service: `domain`, `service`, optional `entity_id` and a `data` object. The domains `shell_command`, `command_line`, `python_script`, `pyscript`, `hassio`, `rest_command`, `script`, `automation` and `homeassistant` are refused. The target goes in `entity_id`: `data` may not carry `entity_id`, `device_id`, `area_id`, `floor_id` or `label_id`. The result never carries the token. In an off-record session the call is refused before anything is sent, and the text strings in `data` are masked for reply tokens before they leave.

---

## Rooms

Opt-in group `channels`, with `OMC_ROOM_EVENTS=1` and the chat routes switched on by `OMC_REPLY_ROUTES=1`. A room is a chat listed in `notifications.reply.rooms` as `platform:chat` (for example `telegram:-100`), with the chat routes of `notifications.reply.routes` that cover it. The daemon records the messages of an allowed sender in a room without waking a session and without any automatic reply or confirmation message. A reply to a notification OMC sent into that chat is still injected into its session, as outside a room, and is not recorded. The newest `historyLimit` messages (default 50) are kept in the state folder, one file per room, with a cursor per message. A room cannot also be a route with `activation: "always"`. Each room needs a route with a pane target, and a Discord or Slack room must be the configured channel; a room that would never record a message is a configuration error.

#### `room_events`

Returns the messages recorded for a room after `sinceCursor` (default 0), as JSON with the newest cursor and the events, framed as untrusted data. The oldest events go first, and the result holds at most 16 KiB of JSON. `dropped` counts the events left for the next call, which starts at the returned `cursor` (the last event shown). An event alone over the cap is returned with its text cut and `textTruncated: true`. A room outside `rooms` is refused with `room-not-allowed`.

#### `room_send`

Sends `text` to a room through the notification chat of its platform. The room must be the chat the notification config names for that platform. A room outside `rooms` is refused with `room-not-allowed`, and nothing is sent.

## Voice calls

Opt-in group `voice`, with the switch `OMC_VOICE_CALL=1`. The tool `voice_call` places and steers a phone call for the owner. The provider and the public address of the local receiver are set in `<claude config dir>/.omc/voice/calls.json` (`provider`: `mock`, `twilio`, `telnyx` or `plivo`; `publicBaseUrl` over https, reached through a tunnel the owner runs; `accountId`; `from` in E.164; `telnyxPublicKey`; `language`; `voice`; `defaultPolicy`; `defaultMode`; `fastModel`; `fastTranscriptionProvider`; `staleCallReaperSeconds`; `ownerNumber`). `voice` is the Twilio Say voice, sent together with `language`. A pl-PL call defaults to `Polly.Ewa`, a Standard Polish voice (Amazon Polly). Twilio bills Standard voices; the free Basic voices (`man`, `woman`) do not speak Polish and are not for production. The Standard price is not checked in this document. Secrets come from the environment: `OMC_TWILIO_AUTH_TOKEN`, `OMC_TELNYX_API_KEY`, `OMC_PLIVO_AUTH_TOKEN` and, for `mode: realtime`, `OMC_VOICE_REALTIME_API_KEY`. Without `calls.json` the provider is `mock`, which places no call.

#### Call modes

| Mode | How it talks | Provider | What it needs | What it costs beside the call | Refused actions |
|------|--------------|----------|---------------|-------------------------------|-----------------|
| `classic` (default) | Twilio recognises the callee's speech; each reply is one agent turn, spoken in one piece when it is ready | `twilio`, `telnyx` or `plivo` | the provider's settings and secret, as above | the provider's charge for the call, and one `claude` run for each reply unless the policy is `none` | none |
| `realtime` | Twilio streams the call audio to a live voice session (`realtimeModel`), which asks the agent through `agent_consult`; `consultModel` writes the answer | `twilio` only | `OMC_VOICE_REALTIME_API_KEY` in the environment or from the secrets helper, external models enabled for the project, and a policy other than `none` | the provider's charge for the call, and the model | `continue_call`, `speak_to_user` |
| `fast` | One `claude` session per call writes each line; Twilio ConversationRelay does the speech recognition and the speech output | `twilio` only | `OMC_TWILIO_AUTH_TOKEN`, the `claude` program on the PATH unless the policy is `none`, and the Predictive and Generative AI/ML Features Addendum accepted in the Twilio console | the provider's charge for the call, Twilio Conversation Relay at 0.07 USD per minute on top of the call price (price seen on the Twilio page on 2026-12-27), and the model (`fastModel`) | `continue_call` |
| `stream` | A Twilio media stream: Deepgram Flux finds the callee's turns and Nova-3 writes the words, and Fish Audio speaks each agent line as it is written; a turn that Nova-3 gives no words for takes Flux's text; a call lasts at most 10 minutes | `twilio` only | `OMC_FISH_API_KEY` and `OMC_DEEPGRAM_API_KEY` in the environment or from the secrets helper, `fishVoiceId` in calls.json, and external models enabled for the project | the provider's charge for the call, the Deepgram and Fish Audio charges, and the model (`fastModel`) | `continue_call` |

Choosing a mode:

- `defaultMode` in calls.json sets the mode of a call that names none. Values: `classic`, `realtime`, `fast`, `stream`. Default `classic`.
- The `mode` of `initiate_call` sets the mode of that call and overrides `defaultMode`.
- The option *Fast phone calls* (`voice-calls:defaultMode`) of the `voice-call` feature in `omc features` writes `fast` when it is on and `classic` when it is off. It cannot set `realtime`.
- A named `fast` or `stream` on a provider other than `twilio` is refused. A `defaultMode` of `fast` or `stream` on another provider runs the call as `classic`, and the result says why.
- A realtime call is refused before the number is dialled when the provider is not `twilio`, external models are disabled for the project, the realtime key is missing, or the policy is `none`.
- A stream call is refused before the number is dialled when external models are disabled for the project. A named stream is also refused when the Fish key, the Deepgram key or `fishVoiceId` is missing. From the settings, a missing key or voice runs the call as `classic` and the result gives the reason.

Keys added for the modes:

- `defaultMode`: `classic`, `realtime`, `fast` or `stream`. Default `classic`. `defaultMode: "stream"` without `fishVoiceId` is rejected by name when the file loads.
- `fishVoiceId`: the Fish Audio voice of a stream call. Required for `stream`; not set by default. It lives only in calls.json.
- `fishModel`: the Fish Audio model of a stream call. Default `s3-pro`.
- `fastModel`: the model of the `claude` session of a fast call. Default `haiku`.
- `fastInstructionsFile`: absolute path of a text file (up to 16 KB) with your standing instructions for every fast call: who the agent is, how it talks, what it must not say. It is read when a call starts and goes to Claude with the first message. If the file is missing, empty or too large, the call runs as `classic` and the result gives the reason. Not set by default.
- `fastTranscriptionProvider`: the transcription provider that Twilio uses on a fast call, such as `Google`. Unset: Twilio's default.

#### Fast mode

- One `claude` process serves the whole call. It starts before the number is dialled, and the greeting is written at once, so a model turn is used even when nobody answers (unless the policy is `none`).
- Each turn of the callee is one turn of that process. Its reply is a JSON object whose `spoken` value is one line of at most 400 characters. The text goes to Twilio as the model writes it, in pieces that end at word ends, so the line is spoken while it is being written.
- The callee can interrupt the agent. The record keeps what the callee heard of the cut line.
- A silent period is 10 s with no reply in progress and the agent not speaking. Three silent periods in a row end the call: it is hung up through the provider's REST API.
- A reply with `"hangup":true` after `spoken` ends the call once that farewell has been spoken, unless the callee or the owner speaks first; the greeting cannot end it.
- If the fast session cannot go on, the call continues as `classic`, starting from the callee's last words that got no reply. The causes are: the `claude` process fails or exits; a reply that is not the JSON object; no first text 10 s after a turn is written; no result 10 s after the last text, unless the whole reply has already been spoken; or an error from Twilio. If Twilio does not call back about the end within 15 s, the call fails with the reason `fast: <reason>` and is hung up.
- With the policy `none` no `claude` process starts, and `fastInstructionsFile` is not read. The agent stays silent, the callee's words are recorded, and `speak_to_user` still speaks the owner's line.
- `continue_call` is refused on a fast call. Use `speak_to_user` for an owner line, or `steer_call` for a note.
- If `claude` is not on the PATH and the policy is not `none`, the call is refused before it is placed. Another start error makes the call `classic` from the start, and the result gives the reason.
- Where the data goes: the callee's speech goes to Twilio and its speech providers, and the text of the conversation goes to Claude. Twilio speaks the owner's lines. The `claude` sessions of fast and classic calls do not load CLAUDE.md files or auto memory. The consultations of a realtime call (`agent_consult`) do not load CLAUDE.md files either.
- The report of a call that began in `fast` has a `Turns` line: the number of turns, then, when a turn sent text, the median and the 95th percentile of the time to the first text sent to Twilio. Each time runs from the start of the turn, when the callee's line reaches the call. It does not include the speech recognition or the voice of the provider, and the report says so. A call that moved to `classic` also has a `Fallback` line with the time and the reason. Reports of `classic` and `realtime` calls have neither line.
- A change to calls.json takes effect after the MCP server is restarted: the server reads the file on its first `voice_call` action and keeps it.
- Fast mode has been tried on one real call.

#### Stream mode

- A stream call runs on Twilio's media stream. The callee hears the agent's lines as Fish Audio speaks them, a line starts as soon as its first words are written, and the callee can interrupt: when the callee speaks while the agent is speaking, the agent stops at once and the callee's words are answered in the next turn. A greeting and an owner line cannot be interrupted; words said meanwhile are answered after them.
- Settings: `fishVoiceId` (required) and `fishModel` (default `s3-pro`) in calls.json; `fastModel` and `fastInstructionsFile` also apply. Environment: `OMC_FISH_API_KEY` and `OMC_DEEPGRAM_API_KEY`. The keys are read from the environment only; they are never written to calls.json, to an error or to a report.
- Where the data goes: the callee's voice goes to Deepgram over two connections, each billed separately: Flux finds the turns and Nova-3 writes the words. The agent's words go to Fish Audio (speech output). The text of the conversation goes to a `claude` session with `fastModel`, as in fast mode. Twilio carries the call audio.
- When no Nova-3 result reaches the end of a turn by the time the turn is reported, or Nova-3 gives no words for it, the turn takes Flux's text. After a Nova-3 failure, every turn takes Flux's text.
- The call lasts at most 10 minutes. Twilio stops it at 660 seconds, and the session ends it 10 minutes after the stream starts.
- If the stream cannot start from the settings (the key or the voice is missing), the call runs as `classic` and the result gives the reason. If the stream fails during the call, Twilio returns to the call's action address and the call continues as `classic` from the callee's last words; the report has a `Fallback` line that names `stream`.
- Stream needs a policy other than `none`: the call's `policy`, or `defaultPolicy` when the call names none. With `none` the call is refused before a number is dialled, named or from `defaultMode`.
- `continue_call` is refused on a stream call. `speak_to_user` and `steer_call` work as on a fast call.
- Stream needs the `twilio` provider and `OMC_TWILIO_AUTH_TOKEN`; it is not available on `telnyx` or `plivo`.

#### `voice_call`

Actions: `initiate_call` (`to`, `task`, optional `policy` and `mode`), `steer_call` (`callId`, `text`), `continue_call` (`callId`), `speak_to_user` (`callId`, `text`), `end_call` (`callId`; writes the report to the owner's pane and to `<stateDir>/<callId>.report.md`; the pane gets the report once, however the call ended, and a report the pane did not get is retried by the next `end_call`), `get_status` (`callId`). Calls are kept in `calls.jsonl`, mode 0600. For a long call, `get_status` keeps the first line (the state) and the end of the transcript; the start that does not fit is cut and marked as cut.

Policy: `none` lets the agent speak no line of its own; `safe-read-only` and `owner` let it answer alone with no tools. `owner` also tells it to propose actions and not promise them.

Mode `classic` on Twilio uses speech turns (Twilio does speech recognition and synthesis). Mode `realtime` on Twilio bridges the call to a live voice session; the session asks the agent through `agent_consult`, and `continue_call` and `speak_to_user` are refused. Telnyx and Plivo calls are outbound speech only: the opening line and the owner's lines are spoken, the callee's words are not captured.

The result of every action is untrusted data.

#### Owner callback

Set `ownerNumber` in `calls.json` (E.164) to turn it on. It is off by default. It needs provider `twilio`, a `from`, and a `defaultPolicy` other than `none`; with it, `defaultMode: realtime` is refused.

Point the Twilio number's voice webhook (Console, Voice configuration, "A call comes in", POST) at `https://<publicBaseUrl>/voice/twilio`. The address must match `publicBaseUrl` exactly, because the signature covers it.

Every call to the Twilio number with no call id gets `<Reject reason="busy"/>`, from the owner's number or from any other. A call with a bad signature gets 403; the signature is checked before any other decision. Without `ownerNumber`, a call without a call id gets 404, as before.

For a call from `ownerNumber` to `from`, the agent calls `ownerNumber` back from `from` 3 seconds later. The callback uses `defaultMode` and `defaultPolicy`, and the fixed task "The callee is the owner of this agent...". Only the number in `calls.json` is ever called, never a number from a request.

The limits are fixed in code:

- One callback at a time. The next one waits 60 seconds after the last one was placed.
- An open call that this process placed blocks callbacks for at most 1 hour, so a lost status cannot block for good. A call left open by an earlier process blocks only inside the 60-second gap.
- At most 5 callbacks an hour and 20 a day. They are counted from the records in `calls.jsonl`, by the owner's number and the fixed task, so a restart does not reset them. A call over a limit gets the busy reject and one log line: `[omc-voice] owner callback refused: the limit of 5 an hour or 20 a day is reached`.
- A request that repeats a `CallSid` already taken gets the busy reject and places nothing. The `CallSid` memory belongs to the process: after a restart a replayed request is taken again, but the limits and the gap still apply.

Closing the runtime cancels a callback that is still waiting. A callback that is being placed when the runtime closes is hung up once it is placed. A callback that cannot be placed is logged as `[omc-voice] owner callback not placed: ...` with the owner number replaced by `[owner number]`. A callback refused because external models are disabled (`stream` mode) writes no record and is logged as `[omc-voice] owner callback refused: stream mode needs external models, which are disabled for this project`.

The transcript of a callback is written to `calls.jsonl`, mode 0600, like the transcript of any call. The callback does not write a report: no `<callId>.report.md` and no pane message. A report comes only from `end_call` with its `callId`, which any session can run later. The callee's words are untrusted data.

The receiver starts on the first `voice_call` `initiate_call`, or when `omc voice serve` runs. While no receiver runs, Twilio cannot fetch the TwiML of the number. Twilio then plays its own error message to the caller, and that call may be billed; the Twilio error 11200 page does not say whether it is. Set a fallback URL on the Twilio number (Voice configuration, Fallback URL), ideally on other infrastructure: Twilio retries on it when the primary URL fails. Point it at a TwiML document that holds only `<Reject reason="busy"/>`. Not verified here: stop the receiver and call from a number that is not the owner's to see what the caller hears and what Twilio bills.

`omc voice serve` runs the receiver on its own, for the time when no session has `voice_call` open. It listens on `127.0.0.1` at the `port` of `calls.json`, prints one line with the port, and stays up until SIGINT or SIGTERM. Then it closes the runtime: a waiting callback is cancelled, and one being placed is hung up. It refuses to start, with a message and exit code 1, when `OMC_VOICE_CALL` is not `1`, when `provider` is `mock` (it opens no port), when `ownerNumber` is not set, or when the port is taken. `ownerNumber` needs provider `twilio`: a `calls.json` with `ownerNumber` and another provider is refused when it is read.

While `omc voice serve` runs, the port is taken. A `voice_call` `initiate_call` from another session with the same `calls.json` then fails with the port error and places no call. The other actions do not use the port.

Twilio documents that `<Reject>` as the first verb is the only way to keep Twilio from answering a call, and that a rejected call is not billed. Nothing here has been checked on a real call. Before relying on the owner callback, check in Twilio Monitor the duration and price of a call from the owner's number, of a call from another number, and of a callback.

## Disabling Tool Groups

Set `OMC_DISABLE_TOOLS` to a comma-separated list of group names to hide those tools from the standalone MCP server and from the in-process server (`omcToolsServer`, `createOmcSession()`) when the server starts. Names are case-insensitive; unknown names are ignored.

```bash
export OMC_DISABLE_TOOLS="lsp,python-repl,project-memory"
```

| Group | Tools hidden |
|-------|--------------|
| `lsp` | all `lsp_*` tools |
| `ast` | `ast_grep_search`, `ast_grep_replace` |
| `python` or `python-repl` | `python_repl` |
| `state` | all `state_*` tools |
| `notepad` | all `notepad_*` tools |
| `memory` or `project-memory` | all `project_memory_*` tools except `project_memory_remove_directive` (group `memory-directives`) |
| `trace` | `trace_timeline`, `trace_summary`, `session_search` |
| `skills` | `load_omc_skills_local`, `load_omc_skills_global`, `list_omc_skills` |
| `shared-memory` | all `shared_memory_*` tools |
| `deepinit` or `deepinit-manifest` | `deepinit_manifest` |
| `wiki` | all `wiki_*` tools |
| `task-list` | `task_list` |
| `stuck-report` | `report_stuck` |
| `agent-result` | `agent_result` |
| `desktop` | `desktop_observe`, `desktop_act` (registered only with `OMC_DESKTOP=1`) |
| `repo-map` | `repo_map` |
| `agent` | `agent_yield` |
| `memory-directives` | `project_memory_remove_directive`, the opt-in group of [Enabling Tool Groups](#enabling-tool-groups) |
| `report-metric` | `report_metric` (registered only with `OMC_REPORT_METRIC=1`) |
| `artifact` | `artifact_publish`, `artifact_list`, `artifact_delete` (opt-in group) |
| `channels` | `room_events`, `room_send` (opt-in group, rooms need `OMC_ROOM_EVENTS=1`) |
| `homeassistant` | `ha_list_entities`, `ha_get_state`, `ha_list_services`, `ha_call_service` (opt-in group) |
| `offload` | `offload_task` |
| `custom` | the tools of the custom tool directories (standalone server only) |
| `document` | `document_read` (on by default) |
| `semantic` | `semantic_search`; also stops the semantic index build at SessionStart and `omc index build` |
| `wish` | `wish_capture`, `ask_later` (registered with `OMC_WISHLIST=1`) |
| `output` | `output_search`, `output_fetch` |
| `recall` | `recall_search` |
| `compress` | `ctx_compress`, `ctx_stats`, and `output_fetch` when the group registers it |
| `sandbox` | `sandbox_snapshot`, `sandbox_fork`, `sandbox_destroy`, `sandbox_release`, `sandbox_list` |
| `sandbox-run` | `sandbox_run`, `sandbox_batch`, `store_add` |
| `interop` | interop tools of the in-process server (registered with `OMC_INTEROP_TOOLS_ENABLED=1`) |
| `effect` | `effect_commit` |
| `acp` | `acp_run` |
| `binary` | all `binary_*` tools |
| `meetings` | `meetings` |
| `mem` | all `mem_*` tools |
| `voice` | `voice_call` |
| `tts` | `tts` (opt-in group) |
| `media` | `media_frame` (registered only with `OMC_MEDIA_UNDERSTANDING=1`), `media_memory_recall` (registered with `OMC_MEDIA_MEMORY=1`) |
| `music` | `generate_music` (opt-in group) |
| `review` | `report_findings` |
| `secrets` | all `secret_*` tools |
| `conflict` | `conflict_list`, `conflict_resolve` (opt-in group) |
| `testreport` | `test_report_import`, `test_report_query` (opt-in group) |
| `web` | `web_search` (opt-in group) |
| `ext` | the extension manager's tools and the tools of the servers it has enabled (registered with `OMC_EXT_MANAGER=1`) |
| `info` | `omc_info` |

The opt-in groups of [Enabling Tool Groups](#enabling-tool-groups) accept the same names here, and this setting wins over `OMC_ENABLE_TOOLS`.

The exported `allCustomTools` aggregate is not filtered by `OMC_DISABLE_TOOLS`.

---

## Extension Manager

`ext_search` shows only the name of a registry entry, the file name of its command and, for a URL, its host. A URL with an `@` shows only its scheme and `<masked>`, and only when `://` follows the scheme (otherwise nothing), because its host can hold a secret. It never shows the arguments or the rest of a URL, and it matches the same text, so a search cannot find a secret in them. A command with a space in it shows no file name, so only its registry name finds it, and its start error gives only the error code, never the server's message. The switch must also be set where `omc setup` runs, because the setup writes the servers that are not dormant to the host configs, and a host starts them from there.

With `OMC_EXT_MANAGER=1` the standalone MCP server offers three tools, `ext_search`, `ext_enable` and `ext_disable`. A server in the MCP registry with `"dormant": true` is not written to the Claude or Codex config. `ext_search` finds such servers by name, command file name or URL host. `ext_enable` starts one over stdio and offers its tools as `ext__<server>__<tool>`; every call goes through the OMC server, and its result is capped at 64 KB and marked as untrusted. In a registry entry, `${VAR}` and `${VAR:-default}` in `command`, `args` and `env` values are expanded from the environment, so a variable from the shell reaches the server only through such an entry. `ext_disable` stops the server and removes its tools. The host sends `notifications/tools/list_changed` after each change. The in-process server (`omcToolsServer`) does not run the extension manager.

## Skill MCP Servers

With `OMC_SKILL_MCP=1` the standalone MCP server offers `skill_mcp_list {skill, server}`, which lists the tools of an MCP server, and `skill_mcp_call {skill, server, tool, arguments}`. A skill declares its servers in its `SKILL.md` frontmatter as one line of JSON:

```yaml
mcp-servers: '{"docs":{"command":"npx","args":["-y","some-docs-server"],"env":{"DOCS_REGION":"eu"}}}'
```

A stdio server (`command`, `args`, `env`) or a streamable HTTP server (`type: "http"`, with `url` and `headers`), or an HTTP+SSE server (`type: "sse"`, with `url` and `headers`, and no OAuth). The server starts at its first call; calls that arrive together share one connection. A server that no call has used for five minutes is closed, and the next call starts it again. A failed start is tried up to three times; a server that does not answer its start within 15 seconds is closed and counts as a failed start. A server does not get the variables of this process: it gets `PATH` and `HOME`, the few variables the MCP SDK adds on Linux and macOS (`USER`, `LOGNAME`, `SHELL`, `TERM`), then the `env` the skill lists. Errors from the server are shown with secrets masked and marked as untrusted; an unknown skill or server is reported as it is. A result is capped at 20 KB and marked as untrusted. The skills read are the builtin skills, the user's skills in `CLAUDE_CONFIG_DIR/skills`, and the project's `.omc/skills` and `.claude/skills` only when `OMC_TRUST_PROJECT_TOOLS=1`.

An HTTP server that answers 401 starts an OAuth 2.0 authorization. The first call returns the authorization address; the browser then returns the code to a listener on `127.0.0.1` on the port of the registration (a random port when that one is taken), and the next call works. A running server that answers 401 with no usable token gives the authorization address the same way. The tokens and the client registration are stored in a file with mode 0600 under `mcp-oauth/` in the OMC config root. A second session on another port uses the stored tokens; it registers a client of its own only for a new authorization, and that authorization's tokens replace the stored ones when it completes. The listener is open while the MCP server runs.

## Custom Tools

> Deprecated: the `custom` tool group, the `custom_tools_reload` tool and these directories are removed in the next major; see [MIGRATION.md](MIGRATION.md).

A user adds tools by putting files into the custom tool directories. They are registered on the standalone MCP server only while `OMC_ENABLE_TOOLS` names the `custom` group. They are read after the host has initialized the session, and the server then sends `notifications/tools/list_changed`, so a slow or broken file does not delay the built-in tools. The directories are:

- the global tools directory, `tools/` under the OMC config root: `OMC_HOME/tools` when `OMC_HOME` is set, otherwise `${XDG_CONFIG_HOME:-~/.config}/omc/tools` on Linux and `~/.omc/tools` on macOS and Windows;
- each directory in `OMC_CUSTOM_TOOLS_PATHS`, separated like `PATH`;
- `tools/` in the OMC root of the project that holds the working directory (`.omc/` at the git top level, or at the workspace marker; the working directory's own `.omc/` when it is outside git and has no workspace marker; or the directory that `OMC_STATE_DIR` selects), only when `OMC_TRUST_PROJECT_TOOLS=1`. Each directory is read once.

A module file (`.mjs`) default-exports a factory `(api) => tool | tool[]`. `api` is `{ cwd, exec, logger, z }`. `exec(program, args)` runs a program without a shell and returns its `stdout`, `stderr` and `code`; a stream larger than 8 MB fails the call. A tool is `{ name, description, schema, annotations?, handler }`:

- `name` matches `^[a-z][a-z0-9_]{2,40}$` and is not the name of a built-in tool;
- `schema` is a raw shape whose fields are built from `api.z` (a schema from another zod copy is refused);
- `handler(args)` returns the result text. A throw is returned as an error result, framed as untrusted output like every other custom result.

A command file (`.json`) describes a tool that runs a shell command:

```json
{
  "name": "count_chars",
  "description": "Counts the bytes of WORD.",
  "command": "printf '%s' \"$WORD\" | wc -c",
  "params": { "WORD": { "type": "string", "description": "The text to count." } },
  "timeoutMs": 5000
}
```

`params` maps an uppercase variable name to `{ type: "string" | "number" | "boolean", description?, optional? }`. A parameter may not take the name of a variable that the shell or a program reads to change how it runs (`PATH`, `HOME`, `SHELL`, `IFS`, `BASH_ENV`, `NODE_OPTIONS`, `PYTHONPATH` and similar, or any `LD_*`, `DYLD_*` or `BASH_FUNC_*` name); such a file is refused when it loads, and the reason is logged. Each parameter reaches the command only as an environment variable, and the whole input as JSON on stdin. The command runs with `/bin/sh` in the server's working directory; `timeoutMs` (default 60000, at most 60000) stops it and its process group. The command text is checked when the file loads with the Bash rules, in the `verify` profile of the role Bash guard and with the `OMC_BASH_INTERCEPT` rules in force: a refused command is not registered, and the reason is logged. Command tools are marked `destructiveHint: true`, and they are not available on Windows.

A result is capped at 64 KB, frame included, and framed as untrusted output. A cut result ends with `[N bytes cut]`, where N counts every byte the command printed past the limit. A command that exits non-zero returns an error result whose text is `exit code N`, then its `stderr`, then its `stdout`, in one frame under the same limit. A call that runs past 60 s returns an error. A file that does not load, and a tool that fails a check, is skipped; the reason is written to stderr as `rejected: <reason>`. A directory in `OMC_CUSTOM_TOOLS_PATHS` that does not exist is logged; the default directories are skipped without a line.

The in-process server (`omcToolsServer`) and the exported `allCustomTools` aggregate do not carry the custom group: only the standalone server configures the custom tool directories.

A directory that cannot be read (for example a file named in `OMC_CUSTOM_TOOLS_PATHS`) is logged and skipped. A module whose import or factory does not finish within 5 s is logged and skipped.

#### `custom_tools_reload`

Loads the custom tools again from their directories. Added, changed and removed files take effect at once, and the standalone server sends `notifications/tools/list_changed` to the host. Its capability is announced only while the `custom` group is enabled.

The reload runs every module file again as code in the server process, and every command file runs its command. It is marked `destructiveHint: true`, so a host that approves tools by their hints asks before the reload runs.

---
