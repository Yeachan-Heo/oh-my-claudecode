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
- [Research Ledger](#research-ledger) — Claim and evidence ledger for research runs (opt-in with `OMC_ENABLE_TOOLS=research`)
- [Skills](#skills) — Internal skill management tools
- [Deepinit Manifest](#deepinit-manifest) — Incremental AGENTS.md regeneration manifest
- [Hindsight](#hindsight) — Memory server tools (opt-in, `OMC_ENABLE_TOOLS=hindsight`)
- [Disabling Tool Groups](#disabling-tool-groups) — Hide tool groups with `OMC_DISABLE_TOOLS`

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

Reads one wiki page by filename, with or without the `.md` extension.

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

`wiki_ingest` then takes a `relations` argument. Each relation needs a `rel` from the table, a `to` page, and an `evidence` quote that appears in the content. A relation that fails a check is not stored, and the page is saved without it. Without the switch, or without the section, relations are ignored and the result says `graph mode off`.

```
wiki_ingest(title="Alice", content="Alice wrote the billing retry logic.", tags=["person"], category="reference", sources=["session-12"], relations=[{"rel": "CONTRIBUTED_TO", "to": "billing", "evidence": "Alice wrote the billing retry logic"}])
```

##### `wiki_graph`

Queries the relations. `op` is `neighbors`, `backlinks` (relations and `[[links]]`), `traverse` (`hops` 1 or 2), `path` (up to 2 hops), `timeline` (relations by `since`), `communities` (connected components over relations), or `export` (`format` json, graphml or jsonld). The graph is built from the live pages on each call. A relation whose evidence is gone from its page is hidden unless `includeStale=true`. The result is cut at 4 KB.

```
wiki_graph(op="traverse", from="alice", hops=2)
```

##### `wiki_relation_audit`

Without `verdicts`, returns a deterministic sample of up to 50 relations with their evidence quotes. Call again with one `{id, correct}` per sampled id; the precision goes to `log.md`, and anything below 90% is marked `below target`.

##### `wiki_merge`

`op="propose"` lists duplicate candidates with their evidence and a confidence; it changes nothing. `op="apply"` refuses unless the pairs are listed in `approved` and `OMC_WIKI_HISTORY=1` is set. With `OMC_WIKI_HISTORY=1` each approved pair is merged with the same merge as `wiki_lifecycle`: the first page of the pair stays and the second is archived.

### Memory index (`OMC_MEMORY_INDEX=1`)

Set `OMC_MEMORY_INDEX=1` when the MCP server starts to answer `wiki_query` from a full-text index instead of the keyword scan. The index is a derived SQLite file at `.omc/state/index/memory.db`; it is rebuilt when the wiki, the project memory or the notepad change, and deleting it is safe. Without the switch, `wiki_query` behaves as before.

With the switch on, these changes apply to the tools:

| Tool | Change |
| --- | --- |
| `wiki_query` | `mode` takes `any` (default), `all` or `phrase`. Each hit has a `Preview` of at most 500 characters, a `Truncated` flag with the `Full length`, and a `Citation` with `path`, `line_start`, `line_end`, `offset`, a snippet of at most 480 characters, and the file's `sha256`. |
| `wiki_read` | Takes `id` as well as `page`: `wiki:<slug>`, `global:<slug>`, `note:<timestamp>`, `directive:<timestamp>` or `notepad:main`. |
| `wiki_lookup` | `name` finds one page by exact slug, title or alias, ignoring case. A miss or several matches are reported. |
| `wiki_add`, `wiki_ingest` | Take `aliases`, which `wiki_lookup` also matches. |

Ranking combines BM25 with freshness (halves every 90 days), an origin weight (stated 1.0, unknown 0.8, inferred 0.7, imported 0.6, tool 0.5), and MMR diversity (lambda 0.7, Jaccard over tokens). `OMC_MEMORY_WEIGHT_<ORIGIN>` (`STATED`, `UNKNOWN`, `INFERRED`, `IMPORTED`, `TOOL`) overrides a weight, and `OMC_MEMORY_MMR=0` turns MMR off. Pages whose `tags` include `auto-captured` have origin `unknown`.

Scope comes from `OMC_MEMORY_SCOPE`: `project` (default), `global` (the shared library only) or `project-tagged` (the project plus the library). The library is read-only: `$OMC_HOME/global-memory/wiki`, or `~/.omc/global-memory/wiki` when `OMC_HOME` is not set.

Vectors are optional. Set `OMC_EMBED_URL` (an `https` URL, or `http` on `127.0.0.1` or `[::1]` only), `OMC_EMBED_MODEL`, and `OMC_EMBED_KEY_ENV` (the name of the variable that holds the API key; the key is sent as a bearer token and never printed). The client calls `POST {url}/embeddings` in the OpenAI format; vector and keyword rankings are fused by reciprocal rank. A changed model or dimension pauses vector search (the result says `vector_paused: true`) until `omc memory index --force`. If the endpoint fails, results come from the keyword index, with one warning per process.

If `better-sqlite3` or FTS5 is not available, the index is skipped with one warning and `wiki_query` uses the keyword scan. `omc memory diagnose` says which part is missing.

### Write guard (`OMC_MEMORY_GUARD=1`)

Set `OMC_MEMORY_GUARD=1` when the MCP server starts. Every memory write (`wiki_ingest`, `wiki_add`, `project_memory_write`, `project_memory_add_note`, `project_memory_add_directive`, and the three `notepad_write_*` tools that write a section) is judged against the stored items of the same tags or category: `duplicate`, `refines`, `merge` (same wiki title), `conflict`, or `clear`. The judge is lexical: it calls no model, so paraphrases with no shared words are not found. The result ends with a `Memory guard:` line for any verdict other than `clear`.

`OMC_MEMORY_CONFLICT_POLICY` decides what a conflict does. `manual_review` (default) keeps both writes and sets `conflicted: true` and `conflict_with` on both sides. `newest_wins` keeps the new write and replaces the older side: a wiki page is superseded (it needs `OMC_WIKI_HISTORY=1`), a note or directive is removed. `append_only` and `auto_reinforce` keep both writes with no flags. Notepad sections cannot carry flags, so a notepad write only reports its verdict. An unknown value is an error.

With the guard on, `memory_conflicts {action: list}` lists the open conflicts, and `memory_conflicts {action: resolve, id, other?, resolution}` settles one: `confirm` keeps `id` and replaces the other side, `contract` withdraws `id`, `revise` rewrites `id` with `content` (a wiki page also needs a `title`), and `allow` keeps both for these exact texts (`.omc/memory/conflict-allowlist.json` holds their sha256). `other` may be left out when `id` has one open conflict. The session start summary shows the open count. Resolving a wiki page needs `OMC_WIKI_HISTORY=1`.

With the guard on, `memory_blacklist {action: add, pattern, kind: substring|regex, sweep?}` refuses every later memory write and restore whose text contains the pattern (case-insensitive for a substring; a regex is at most 256 characters and must pass safe-regex). The refusal names the entry as `BLACKLISTED:<id>`. `sweep: true` also deletes the stored pages, notes and directives that match. `list` shows the entries (`.omc/memory/blacklist.json`); `remove {id}` deletes one.

### History (`OMC_WIKI_HISTORY=1`)

Set `OMC_WIKI_HISTORY=1` when the MCP server starts. A write that replaces a page keeps the replaced bytes in `.omc/wiki/.history/<slug>/<revision>.md`, with a row in `index.jsonl`, and the page carries a `revision` number. At most 50 stored versions are kept per page; older ones fold into one range that reads report as `retention_window`. Without the switch, pages are written as before and no history is kept.

With the switch on:

- `wiki_read`, `wiki_query` and `wiki_list` take `knownAsOf` (the version recorded at or before that instant) and `asOf` (the version that holds at that world time, from `valid_from` and `valid_until`). `wiki_read` also takes `revision`. A read states a `verdict` (`value`, `no_recorded_assertion`, `withdrawn`, `ended` or `not_retained`) and a coverage line that names any gap (`before_retained_history` or `retention_window`). These reads do not use the memory index.
- `wiki_history` lists the stored versions of a page, newest first.
- `wiki_lifecycle` runs `correct` (a new page replaces one, which becomes superseded), `withdraw`, `supersede` (one page replaces up to 25), `merge` (the page named by `other` moves to `.omc/wiki/archive/` and its links point to `page`) and `undo` (reverts the request named by `target`). `expectedRevision` must match the page revision, or nothing is written. A repeated `requestId` returns the stored receipt from `.omc/wiki/.receipts/`.
- `wiki_query` and `wiki_list` leave out superseded and withdrawn pages unless `includeInactive` is true. `index.md` lists active pages only.
- `wiki_delete` removes a page together with its history.
- `omc memory history <slug> [--as-of <time>] [--known-as-of <time>]` prints the versions, or the verdict and coverage for a time.
- `lintWiki` reports `superseded-link` (a link to a superseded page, with its replacement) and `validity-expired` (an active page whose `valid_until` has passed).

---

### Claims (`OMC_WIKI_CLAIMS=1`)

Set `OMC_WIKI_CLAIMS=1` when the MCP server starts. A claim is a statement about a wiki page that rests on evidence. Each claim is a file under `.omc/wiki/claims/`, and each evidence descriptor is a file under `.omc/wiki/evidence/`. Claims are not pages and are not listed as pages.

With the switch on:

- `wiki_evidence` attaches a file (its sha256 is stored, and the file is copied when it is 1 MiB or less) or a reference (`url`, `session`, `command`, `page`). `get` returns the record with its state: `ok`, `drift` (the file changed after attach), `missing` or `not-hashed`. `reconcile` lists the drifted and missing files; with `dryRun: false` it stores the current hashes.
- `wiki_claim` runs `add`, `annotate` (`reaffirms`, `updates` or `contradicts`), `correct`, `withdraw` and `get`. Writes need a `requestId` and return a receipt; a repeated request id returns the same receipt. `add` needs at least one evidence id and returns `reuse:<id>` when the subject already has the same statement as an active claim.
- `.omc/wiki/ontology.json` may add claim kinds (`claim_kinds`) and relation types (`relation_types`). While the file exists, writes must pass `expectedOntologyFingerprint`, which `wiki_status` returns. A relation claim's `relation_type` must be a row of the `## Relations` table of `SCHEMA.md` when that table exists.
- `wiki_claims` searches the active claims in the modes `auto`, `raw-claim`, `source-evidence`, `find-person` and `route-question`.
- `wiki_timeline` lists the active claims by `occurred_at`, `recorded_at`, `updated_at` or `due_at`, grouped by day or by source.
- `wiki_status` returns the ontology fingerprint, the counts, and the evidence that drifted or went missing.
- `wiki_lint` adds `claim-contradiction` (two active claims of one subject and kind with different statements and no `reaffirms` link), `claim-health` (no evidence, drift, missing file, or past `expires_at`) and `privacy-review` (a claim with recall fields that rests on private evidence). `wiki_lint {writeReports: true}` and `omc memory report` write `.omc/wiki/reports/lint.md`.
- With `OMC_WIKI_GRAPH=1`, active relation claims are edges of `wiki_graph`.

## Task List

Task list of this agent. Registered only when `OMC_TASK_LIST=1` is set when the MCP server starts.

### Tool

#### `task_list`

Sends the whole list as `items`, or changes it with `advance`, `done`, and `start`, as in `update_plan`. One task is one checkable result. The task in progress carries a `note` that says what is being done and why.

```
task_list(items=[{"content": "Write tests", "status": "in_progress", "note": "Covering the parser edge cases"}])
task_list(done=[1], advance=true)
```

---

## Skills

Internal skill management tools used by the runtime to load and list available skills.

### Tools

#### `load_omc_skills_local`

Loads skills from the local project directory (`.omc/skills/`).

```
load_omc_skills_local()
```

#### `load_omc_skills_global`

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

## Memory Layers (`mem` group)

Set `OMC_ENABLE_TOOLS=mem` to register three tools that search prior transcripts of the current project in three steps: `mem_search` finds rows and returns their ids, `mem_timeline` shows the rows around one id in time order, and `mem_get` reads the chosen rows whole. Transcripts are indexed on each call, and only files that changed since the last call are read again. The index lives in the project's OMC state directory and does not expire. A row id is ten hexadecimal characters.

#### `mem_search`

Step 1 of 3. Returns one line per row: id, time (UTC), kind and a title of up to 80 characters. Only `transcript` rows are searched unless `kind` names another kind.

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

## Research Ledger

Claim ledger for a research run. Each claim gets evidence entries and a verdict: `accepted`, `rejected`, or `uncertain`. Registered only when the `research` group is enabled with `OMC_ENABLE_TOOLS=research`.

### Storage Path

```
.omc/research/runs/<researchSessionID>/ledger.json
```

The first write creates the file, so the ledger works without a research run start. Each write reads and writes the file under a lock, so parallel calls keep all their entries.

### Tool

#### `research_ledger`

One tool with an `op` field:

- `claim`: adds a claim with `claim`, `confidence`, `unknowns`, `evidenceNeeded`, `counterexampleQueries`, `sourceConflictPolicy`, `dropCondition`, and `verifierChecks`. At least one `counterexampleQueries` entry is required. Returns the `claimId` (`c1`, `c2`, ...).
- `evidence`: adds an entry to the claim `claimId` with `source`, `confidence`, `verdict` (`support`, `contradict`, or `uncertain`), and an optional `note`.
- `evaluate`: gives the verdict of `claimId`, or of every claim when `claimId` is omitted, and stores it with its time.
- `status`: counts the claims by verdict.

Verdict rules: a claim without evidence is `uncertain`. A claim that only counterexamples contradict is `rejected`. A support and a contradiction together are `rejected`. A `dropCondition` that names a counterexample, a conflict, or an unresolved item rejects the claim when a matching entry exists. Otherwise an `uncertain` entry leaves the claim `uncertain`, and a claim with a supporting entry is `accepted`.

Limits: 200 claims, 2000 evidence entries, 2000 characters per text field, 20 items per list. The `evaluate` output is shown in full up to 2 KB; a longer one is replaced by a count summary and the path of the ledger file.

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
| `github` | `github_view` |
| `telegram` | `telegram_send_file` |
| `codegraph` | `codegraph` |
| `hindsight` | `hindsight_recall`, `hindsight_retain`, `hindsight_reflect` |
| `research` | `research_start`, `research_ledger`, `research_exec`, `research_complete` |
| `ssh` | `ssh_exec` |
| `image` | `generate_image` |
| `mem` | `mem_search`, `mem_timeline`, `mem_get` |

## Telegram

Opt-in group `telegram`. It uses the Telegram notification settings (`OMC_TELEGRAM_BOT_TOKEN`, `OMC_TELEGRAM_CHAT_ID`), and the tool is not registered without them.

#### `telegram_send_file`

Sends a project file to the Telegram chat as a document, without compression. Images are sent as documents too. The path must lie inside the project; files under `.git`, `.omc` and `.claude`, `.env*` files, `*.pem` and `id_rsa*` are refused. Files over 50 MiB are refused. The bot token never appears in the result.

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
| `memory` or `project-memory` | all `project_memory_*` tools |
| `trace` | `trace_timeline`, `trace_summary`, `session_search` |
| `skills` | `load_omc_skills_local`, `load_omc_skills_global`, `list_omc_skills` |
| `shared-memory` | all `shared_memory_*` tools |
| `deepinit` or `deepinit-manifest` | `deepinit_manifest` |
| `wiki` | all `wiki_*` tools |
| `task-list` | `task_list` |
| `interop` | interop tools of the in-process server (registered with `OMC_INTEROP_TOOLS_ENABLED=1`) |
| `mem` | all `mem_*` tools |

The opt-in groups of [Enabling Tool Groups](#enabling-tool-groups) accept the same names here, and this setting wins over `OMC_ENABLE_TOOLS`.

The exported `allCustomTools` aggregate is not filtered by `OMC_DISABLE_TOOLS`.
