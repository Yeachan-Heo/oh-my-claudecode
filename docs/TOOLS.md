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
- [Task List](#task-list) — Subagent task list (opt-in with `OMC_TASK_LIST=1`)
- [Agent Result](#agent-result) — Saved final report of a subagent (opt-in with `OMC_AGENT_RESULT=1`)
- [CodeGraph](#codegraph) — Code graph questions through the CodeGraph CLI (opt-in with `OMC_ENABLE_TOOLS=codegraph`)
- [Semantic Index](#semantic-index) — Find code by meaning from a local or remote embedding model (opt-in with `OMC_SEMANTIC_INDEX=1`)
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
- [Document](#document) — Reads the text of docx, xlsx and pptx files (opt-in with `OMC_ENABLE_TOOLS=document`)
- [Remote Tasks](#remote-tasks) — Runs a task on another OMC host through ssh (opt-in with `OMC_ENABLE_TOOLS=remote`)
- [Vision](#vision) — Describe images with the profile's vision model (opt-in with `OMC_ENABLE_TOOLS=vision`)
- [Info](#info) — Harness state report `omc_info` (opt-in with `OMC_ENABLE_TOOLS=info`)
- [Custom Tools](#custom-tools) — Tools from user files in the custom tool directories (opt-in with `OMC_ENABLE_TOOLS=custom`, standalone server only)
- [Image](#image) — Generates and edits images with a provider (opt-in with `OMC_ENABLE_TOOLS=image`)
- [Secrets](#secrets-opt-in-group-secrets) — Stored secrets kept out of the conversation (opt-in with `OMC_ENABLE_TOOLS=secrets`)
- [Test Report](#test-report) — Vitest JSON report snapshots and bounded queries (opt-in with `OMC_ENABLE_TOOLS=testreport`)
- [Web Search](#web-search) — Web search through a configured provider (opt-in with `OMC_ENABLE_TOOLS=web`)
- [Disabling Tool Groups](#disabling-tool-groups) — Hide tool groups with `OMC_DISABLE_TOOLS`
- [X](#x) — Reads an X page through the hosted x_search tool of xAI (opt-in with `OMC_ENABLE_TOOLS=x`)
- [GitLab](#gitlab) — Reads and changes GitLab through the `glab` CLI (opt-in with `OMC_ENABLE_TOOLS=gitlab`)
- [Code Index](#code-index) — Search and structure of the project code, with prompt pointers (opt-in with `OMC_ENABLE_TOOLS=code`)
- [Media Frames](#media-frames) — `media_frame` tool, with media understanding before a turn (`OMC_MEDIA_UNDERSTANDING=1`)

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

When a session ID is provided, the session-scoped path is used; otherwise the legacy path is used as a fallback.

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

```
state_write(mode="ralph", state={
  active: true,
  current_phase: "execution",
  iteration: 3,
  max_iterations: 10
})
```

#### `state_clear`

Deletes the state file for a given mode.

```
state_clear(mode="ralph")
state_clear(mode="ralph", session_id="abc123")
```

When called without a session ID, clears the legacy file.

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
state_clear(mode="autopilot")
```

**Check active modes:**

```
state_list_active()
→ [{session_id: "abc123", mode: "ralph", active: true}]
```

---

## Notepad

Notepad is a persistent note system that survives context window compaction. In long sessions, when important information from early in the conversation is pushed out of context, notes saved to Notepad are restored after compaction.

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

Saves a note at the highest priority. Restored first during compaction.

```
notepad_write_priority(content="This project uses TypeScript strict mode")
```

Use for architecture decisions, critical constraints, and information that must never be forgotten.

#### `notepad_write_working`

Saves the current working context. General-purpose notes.

```
notepad_write_working(content="Currently refactoring auth module, 3/5 files done")
```

Use for progress tracking, next steps, and information discovered during work.

#### `notepad_write_manual`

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

When Claude Code compacts context:

1. Notepad contents are included in the compaction result
2. Priority notes are restored first
3. Working notes are restored next
4. Pruned notes are excluded

Core context is preserved even in very long sessions.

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

> **Warning:** This completely replaces existing content. For partial updates, use `project_memory_add_note` or `project_memory_add_directive` instead.

#### `project_memory_add_note`

Adds a note about the project.

```
project_memory_add_note(note="src/utils/ should contain pure functions only")
```

Use for project structure, patterns, and learned knowledge.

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

| | Notes | Directives |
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
| Compaction | Restored during compaction | Always available |

### Usage Patterns

**Register project rules:**

```
project_memory_add_directive("This repo uses conventional commits")
project_memory_add_directive("Files under src/generated/ must not be edited manually")
```

**Record codebase structure:**

```
project_memory_add_note("API layer: src/api/ → src/services/ → src/repositories/")
project_memory_add_note("Auth: JWT + passport.js, implemented in src/auth/")
```

**Record learned knowledge:**

```
project_memory_add_note("tsconfig paths settings need to be kept in sync with jest.config")
```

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

When applying (`dryRun=false`), a file that cannot be written safely is reported as `Failed to write <file>: <reason>` and is not counted as replaced. Files are refused when they are not writable, or when they have other hard links (the write would split them). The new content is written to a new file that replaces the old one, so file watchers see a rename rather than a change, and the file keeps its mode and owner. On Windows, when the rename is refused because another process holds the file open, the content is written into the existing file instead and the file is listed as `Written in place (rename refused)`.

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

Returns session IDs, timestamps, source paths, and matching excerpts as structured JSON.

### Related CLI: `omc session friction report`

Use `omc session friction report --since 24h` for a local-only context-bloat and operator-friction report. The report summarizes metadata from local transcript/session/replay artifacts with counts, sizes, timestamps, and signal codes, and avoids raw prompt/session content by default. Use `--json` for local dashboards or audit scripts.

---

## Trace

Analyze agent flow trace data for debugging and performance analysis.

### Tools

#### `trace_timeline`

Displays hooks, keywords, skills, agents, and tools in chronological order.

```
trace_timeline()
```

#### `trace_summary`

Aggregates hook statistics, keyword frequency, skill activations, mode transitions, and tool bottlenecks.

```
trace_summary()
```

---

## Shared Memory

Cross-agent shared memory for team coordination. Enables agents to share data across team boundaries during coordinated workflows.

The tools are registered only when `agents.sharedMemory.enabled` is not `false` in the OMC config file (`$CLAUDE_CONFIG_DIR/.omc-config.json`, or `~/.claude/.omc-config.json` when unset). The default is `true`. The setting is read when the MCP server starts.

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

Persistent project knowledge pages, stored in the project's `.omc/wiki/` directory.

### Tools

#### `wiki_ingest`

Processes knowledge into wiki pages. Creates a new page or merges into an existing one (append strategy, never replaces). One ingest can update several pages through cross-references.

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

Reads one wiki page by filename, with or without the `.md` extension. With `OMC_WIKI_HISTORY=1`, a superseded page says so and names its successor, and a withdrawn page gives its state without its text.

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

`op="propose"` lists duplicate candidates with their evidence and a confidence; it changes nothing. `op="apply"` refuses unless the pairs are listed in `approved` and `OMC_WIKI_HISTORY=1` is set. With `OMC_WIKI_HISTORY=1` each approved pair is merged with the same merge as `wiki_lifecycle`: the first page of the pair stays and the second is archived.

### Memory index (`OMC_MEMORY_INDEX=1`)

Set `OMC_MEMORY_INDEX=1` when the MCP server starts to answer `wiki_query` from a full-text index instead of the keyword scan. The index is a derived SQLite file at `.omc/state/index/memory.db`; it is rebuilt when the wiki, the project memory or the notepad change, and deleting it is safe. Without the switch, `wiki_query` behaves as before.

With the switch on, these changes apply to the tools:

| Tool | Change |
| --- | --- |
| `wiki_query` | `mode` takes `any` (default), `all` or `phrase`. Each hit has an `Id` line (`wiki:<slug>` or `global:<slug>`) that `wiki_read` takes as `id`, and a `Preview` of at most 500 characters, a `Truncated` flag with the `Full length`, and a `Citation` with `path`, `line_start`, `line_end`, `offset`, a snippet of at most 480 characters, and the file's `sha256`. For a `note:` or `directive:` hit, `line_start` and `line_end` are the lines of its entry in the project memory file, and `sha256` is that file's hash. |
| `wiki_read` | Takes `id` as well as `page`: `wiki:<slug>`, `global:<slug>`, `note:<timestamp>`, `directive:<timestamp>` or `notepad:main`. |
| `wiki_lookup` | `name` finds one page by exact slug, title or alias, ignoring case. An active page answers before an inactive one. A miss or several matches are reported. |
| `wiki_add`, `wiki_ingest` | Take `aliases`, which `wiki_lookup` also matches. Aliases are trimmed, and blanks and repeats (ignoring case) are dropped. |

Ranking combines BM25 with freshness (halves every 90 days), an origin weight (stated 1.0, unknown 0.8, inferred 0.7, imported 0.6, tool 0.5), and MMR diversity (lambda 0.7, Jaccard over tokens). `OMC_MEMORY_WEIGHT_<ORIGIN>` (`STATED`, `UNKNOWN`, `INFERRED`, `IMPORTED`, `TOOL`) overrides a weight, and `OMC_MEMORY_MMR=0` turns MMR off. Pages whose `tags` include `auto-captured` have origin `unknown`.

Scope comes from `OMC_MEMORY_SCOPE`: `project` (default), `global` (the shared library only) or `project-tagged` (the project plus the library). The library is read-only: `$OMC_HOME/global-memory/wiki`, or `~/.omc/global-memory/wiki` when `OMC_HOME` is not set.

Vectors are optional. Set `OMC_EMBED_URL` (an `https` URL, or `http` on `127.0.0.1` or `[::1]` only), `OMC_EMBED_MODEL`, and `OMC_EMBED_KEY_ENV` (the name of the variable that holds the API key; the key is sent as a bearer token and never printed). The client calls `POST {url}/embeddings` in the OpenAI format; vector and keyword rankings are fused by reciprocal rank. A changed model or dimension pauses vector search (the result says `vector_paused: true`) until `omc memory index --force`. Each text is cut to 6000 characters before it is sent. If the endpoint fails, results come from the keyword index, with one warning per process, and the endpoint is not called again for 5 minutes. A text the endpoint refuses with HTTP 400, 413 or 422 is left out of the vectors for that model and is not sent again; the other texts are still filled. Vectors still missing on an open (after a failed or skipped fill, or after `OMC_EMBED_URL` was set on an existing index) are filled by the next query or `omc memory index`.

If `better-sqlite3` or FTS5 is not available, the index is skipped with one warning and `wiki_query` uses the keyword scan. `omc memory index` exits with 1 and points to `omc memory diagnose`, which says which part is missing. A file that is not a readable database is rebuilt on the next search.

### Write guard (`OMC_MEMORY_GUARD=1`)

Set `OMC_MEMORY_GUARD=1` when the MCP server starts. Every memory write (`wiki_ingest`, `wiki_add`, `project_memory_write`, `project_memory_add_note`, `project_memory_add_directive`, and the three `notepad_write_*` tools that write a section) is judged against the stored items of the same tags or category: `duplicate`, `refines`, `merge` (same wiki title), `conflict`, or `clear`. The judge is lexical: it calls no model, so paraphrases with no shared words are not found. The result ends with a `Memory guard:` line for any verdict other than `clear`.

`OMC_MEMORY_CONFLICT_POLICY` decides what a conflict does. `manual_review` (default) keeps both writes and sets `conflicted: true` and `conflict_with` on both sides. `newest_wins` keeps the new write and replaces the older side: a wiki page is superseded (it needs `OMC_WIKI_HISTORY=1`), a note or directive is removed. `append_only` and `auto_reinforce` keep both writes with no flags. Notepad sections cannot carry flags, so a notepad write only reports its verdict. An unknown value is an error.

With the guard on, `memory_conflicts {action: list}` lists the open conflicts, and `memory_conflicts {action: resolve, id, other?, resolution}` settles one: `confirm` keeps `id` and replaces the other side, `contract` withdraws `id`, `revise` rewrites `id` with `content` (a wiki page also needs a `title`), and `allow` keeps both for these exact texts (`.omc/memory/conflict-allowlist.json` holds their sha256). `other` may be left out when `id` has one open conflict. The session start summary shows the open count. Resolving a wiki page needs `OMC_WIKI_HISTORY=1`.

With the guard on, `memory_blacklist {action: add, pattern, kind: substring|regex, sweep?}` refuses every later memory write (notes, directives, wiki pages, the project memory as a whole, a `memory_conflicts` revise) and restore whose text contains the pattern; the `<remember>` tags that the output hooks store and the automatic project learning are not checked (case-insensitive for a substring; a regex is at most 256 characters and must pass safe-regex). The refusal names the entry as `BLACKLISTED:<id>`. `sweep: true` also deletes the stored pages, notes and directives that match. `list` shows the entries (`.omc/memory/blacklist.json`); `remove {id}` deletes one.

The native memory check runs inside the PreToolUse hook `scripts/pre-tool-enforcer.mjs` on Write, Edit and MultiEdit (its logic is in `scripts/memory-write-guard.mjs`) and judges the same way the native memory files that Claude Code writes itself: only `<config dir>/projects/<project>/memory/<name>.md`, at exactly that depth (the config dir is `CLAUDE_CONFIG_DIR`, else `~/.claude`). A text that matches a blacklist entry is denied with `BLACKLISTED:<id>`; a text that conflicts with a stored wiki page asks for confirmation. `OMC_MEMORY_GUARD=1` must be set in the environment of the hook process; the `OMC_MEMORY_CONFLICT_POLICY` setting does not apply to this hook. The hook loads the built modules under `dist/`, so it needs a build; without them only the blacklist is checked, and a message goes to stderr. A blacklist or allowlist file that is not a JSON array makes the hook ask instead of allowing. The check runs for every Write, Edit and MultiEdit and returns at once while the switch is off; with the switch on it starts git once per write to find the project root.

### History (`OMC_WIKI_HISTORY=1`)

Set `OMC_WIKI_HISTORY=1` when the MCP server starts. A write that replaces a page keeps the replaced bytes in `.omc/wiki/.history/<slug>/<revision>.md`, with a row in `index.jsonl`, and the page carries a `revision` number. At most 50 stored versions are kept per page; older ones fold into one range that reads report as `retention_window`. Without the switch, pages are written as before and no history is kept.

With the switch on:

- `wiki_read`, `wiki_query` and `wiki_list` take `knownAsOf` (the version recorded at or before that instant) and `asOf` (checks that the selected version holds at that world time, by its `valid_from` and `valid_until`; `asOf` does not choose a version). Nothing sets `valid_from` or `valid_until` on its own: `correct` carries them over from the page it replaces, and otherwise they are written by hand. `wiki_read` also takes `revision`. A read states a `verdict` (`value`, `no_recorded_assertion`, `withdrawn`, `ended` or `not_retained`) and a coverage line that names any gap (`before_retained_history` or `retention_window`). A page whose text at that time was folded out of the history (beyond the 50 retained versions) gives `not_retained`. `wiki_query` and `wiki_list` do not search or list such pages and name them in a line under the result. These reads do not use the memory index.
- `wiki_history` lists the stored versions of a page, newest first.
- `wiki_lifecycle` runs `correct` (a new page replaces one, which becomes superseded), `withdraw`, `supersede` (one page replaces up to 25), `merge` (the page named by `other` moves to `.omc/wiki/archive/` and its links point to `page`) and `undo` (reverts the request named by `target`: a page the request created is removed and its history kept; a page it changed gets its earlier content back as a new version with a higher `revision`, and the version it replaced stays in the history). `expectedRevision` must match the page revision, or nothing is written. A repeated `requestId` returns the stored receipt from `.omc/wiki/.receipts/`.
- `wiki_query` and `wiki_list` leave out superseded and withdrawn pages unless `includeInactive` is true. `index.md` lists active pages only.
- `wiki_delete` removes a page together with its history, except the versions that a merge archived under the same name: those stay, up to and including the last archive row.
- `omc memory history <slug> [--as-of <time>] [--known-as-of <time>]` prints the versions, or with a time the verdict, the coverage and the text of the version it selects. `--known-as-of` selects the version recorded at or before that instant; `--as-of` checks that version's `valid_from` and `valid_until`, or the current version's when `--known-as-of` is left out.
- `lintWiki` reports `superseded-link` (a link to a superseded page, with its replacement) and `validity-expired` (an active page whose `valid_until` has passed).

---

### Claims (`OMC_WIKI_CLAIMS=1`)

Set `OMC_WIKI_CLAIMS=1` when the MCP server starts. A claim is a statement about a wiki page that rests on evidence. Each claim is a file under `.omc/wiki/claims/`, and each evidence descriptor is a file under `.omc/wiki/evidence/`. Claims are not pages and are not listed as pages.

With the switch on:

- `wiki_evidence` attaches a file (its sha256 is stored, and the file is copied when it is 1 MiB or less) or a reference (`url`, `session`, `command`, `page`). `get` returns the record with its state: `ok`, `drift` (the file changed after attach), `missing` or `not-hashed`. `reconcile` lists the drifted and missing files; with `dryRun: false` it stores the current hashes.
- `wiki_claim` runs `add`, `annotate` (`reaffirms`, `updates` or `contradicts`), `correct`, `withdraw` and `get`. Writes need a `requestId` and return a receipt; a repeated request id returns the same receipt. `add` needs at least one evidence id and returns `reuse:<id>` when the subject already has the same statement as an active claim. `annotate` takes its own `assertionOrigin`, author, confidence and dates and inherits none of them; `reaffirms` repeats the statement (omit `text`), `contradicts` needs `text`. `correct` and `annotate` apply the fields they are given.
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

One query over the context stores. Registered only when `OMC_RECALL_SEARCH=1` is set when the MCP server starts. The stores are the notepad, project memory, wiki, shared memory, the output index and session history; `scopes` picks some of them (default: all six). Each scope is read in parallel and asked for up to four times `limit` (at most 40) before the word filter; an async scope that runs past 3 s is named in `scope_errors`, while a synchronous read (notepad, project memory, shared memory) is not cut off. A keyword hit (notepad, project memory, wiki, shared memory) needs at least half of the query words, counted over the whole text: a query word counts when it is a word of the text, or the start of a longer word of the text (a query word of two characters or fewer must be a whole word; a CJK word counts as a substring). The output index keeps the hits its own search matched (any word, stems included), so it is not limited to half; its score is the share of the query words counted the same way, and an output hit below 0.5 is listed after the session history hits. Session history keeps only the entries that hold every query word (score 1.00), and a `recall_search` call, or the reply of one, stored in the transcript is not a hit. Hits are labelled with their scope, duplicates by normalized text are dropped, and project scopes come before session history. A scope that fails is named in `scope_errors` and the others still answer. With `OMC_MEMORY_INDEX=1` the notepad, project-memory and wiki scopes are answered by the memory index.

### Tools

#### `recall_search`

Hits for `query` (at most `limit`, 1 to 10, default 5). A reply is at most 3 000 bytes.

```
recall_search(query="blue green deploy")
recall_search(query="blue green deploy", scopes=["wiki"])
```

---

## Compress on Request

Compress a file of the project, or a text, on the model's request, and read the original back. Registered with `OMC_ENABLE_TOOLS=compress` (see [Enabling Tool Groups](#enabling-tool-groups)). The cut is the one of compressed tool results (`OMC_COMPRESS_OUTPUT`): a log, search result, diff or JSON document is cut, and a text that the cut does not shrink by 20% and 1 KiB is not returned. The masked original is kept in the `output` index for 7 days and in `<state root>/state/compress/<session>/<sha12>.txt`. Each call appends a row to `<state root>/state/compress/savings.jsonl` (30 days), which `ctx_stats` sums. While the `secrets` group is on, stored secret values are masked before the text is cut or kept; when the secret store cannot be read, `ctx_compress` keeps nothing and returns no content.

### Tools

#### `ctx_compress`

Compresses `path` (a file of the project, read by the server, so its text does not pass through the model) or `content` (a text); give exactly one. The reply holds the compressed text, `hash` (12 characters), the token estimates (4 bytes per token; no tokenizer runs), the savings in percent, and the call `output_fetch {sha: <hash>}` that reads the original. The reply is at most 8 KiB: a cut text that is longer keeps its start and its end, with a line `[N bytes cut]` between them, and the savings count the bytes of the cut text the reply returns. A file outside the project is refused. A text larger than 2 MiB (after masking) is not compressed, and the reply says so. `output_fetch` belongs to the `output` category: with `OMC_DISABLE_TOOLS=output` it is not registered, so the reply omits the `retrieve` line and the group instruction does not promise it. The original is still kept in the index and the state root.

```
ctx_compress(path="logs/app.log")
```

#### `ctx_stats`

Sums of `ctx_compress`: compressions and bytes before and after, for the session (`scope="session"`, the default) or for every session in the savings log (`scope="all"`). The session is `OMC_SESSION_ID`: the savings row and the stored original carry it. Without `OMC_SESSION_ID` the calls write the session `unknown`, and `scope="session"` counts every session instead; the reply says so. `OMC_COMPRESS_STATS=off` hides this tool; `output_fetch` stays.

```
ctx_stats(scope="all")
```

---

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
