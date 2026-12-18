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
- [CodeGraph](#codegraph) — Code graph questions through the CodeGraph CLI (opt-in with `OMC_ENABLE_TOOLS=codegraph`)
- [Semantic Index](#semantic-index) — Find code by meaning from a local or remote embedding model (opt-in with `OMC_SEMANTIC_INDEX=1`)
- [Skills](#skills) — Internal skill management tools
- [Deepinit Manifest](#deepinit-manifest) — Incremental AGENTS.md regeneration manifest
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

---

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

## CodeGraph

Questions about the project's code graph, answered by the local [CodeGraph](https://github.com/colbymchenry/codegraph) CLI. Registered only when `OMC_ENABLE_TOOLS` names the `codegraph` group. The tool is read-only: it never indexes, so run `codegraph init` in the project first. It runs the `codegraph` executable from `PATH`, or the one named by `OMC_CODEGRAPH_BIN`, which must be the absolute path of an existing executable file. Each run has a 60-second limit.

### Tool

#### `codegraph`

Operations: `explore` (context for a question), `search` (symbol search, `limit` from 1 to 100, default 10), `callers`, `callees`, `impact` (blast radius of changing a symbol), and `status` (index health). `callers`, `callees`, `impact`, `search` and `explore` need `target`. `maxFiles` (1 to 100) caps the source files that `explore` includes. Answers are capped at 24 KB and marked as untrusted data.

```
codegraph(op="callers", target="parseConfig")
codegraph(op="status")
```

---

## Semantic Index

Finds project code by meaning. The index is off by default. `OMC_SEMANTIC_INDEX=1` registers the `semantic_search` tool when the MCP server starts, enables `omc index build`, and makes SessionStart build the index in a background process. With the switch off, no process starts and no file is read for the index.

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

Text files under the project root. Left out: matches of `.gitignore` and `.omcignore` (same syntax; only the root files are read), `node_modules`, `dist`, `.git`, `.omc`, `.env*`, private key files (`id_rsa`, `*.pem`, `*.key`, `*.p12`, `*.pfx`), binary files and files over 1 MB. Symbolic links are not followed.

Chunks have 100 to 1000 characters. JavaScript, TypeScript, Python, Go, Rust and Java files are cut at functions, classes and methods; other files are cut at lines. Secrets are masked before the text is embedded and stored.

The index is `<omcRoot>/state/semantic-index/index.db`. The first build fixes the model and the vector size. Changing either one needs `omc index clear`.

### Commands

- `omc index build`: embeds the changed files (needs `OMC_SEMANTIC_INDEX=1`).
- `omc index status [--json]`: files, chunks, model, vector size and time of the last run.
- `omc index clear`: deletes the index.

### Tool

#### `semantic_search`

Hits carry the path, the line range, the score and a snippet of at most 800 characters, framed as untrusted data. `limit` is 1 to 50 (default 10); `path` keeps only files under a prefix. For a structural question, such as a symbol or its callers, use `ast_grep_search` or `codegraph`.

```
semantic_search(query="user login token", limit=5, path="src/auth")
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

## Repository Map

Set `OMC_REPO_MAP=1` to register the `repo_map` tool on the standalone MCP server and the in-process server when the server starts. It is off by default. The tool prints the definitions of a folder (file, line, signature) ranked by how often other files use them, cut to a token budget (`budget_tokens`, default 1024, maximum 4096). Focus files and recently changed git files rank first. Parsing needs the native `@ast-grep/napi` runtime; without it the tool returns the install hint instead of an error. `OMC_DISABLE_TOOLS=repo-map` hides the tool.

## Mermaid

Renders a Mermaid diagram to plain text for the terminal. Opt-in: registered only when `mermaid` is named in `OMC_ENABLE_TOOLS`.

### Tool

#### `render_mermaid`

Renders Mermaid source with beautiful-mermaid. Takes `mermaid` (up to 20000 characters) and an optional `config` (`useAscii`, `paddingX`, `paddingY`, `boxBorderPadding`; the spacing values are 0 to 20). The renderer runs in the tool worker with a 15 second limit. The result is capped at 16 KB; the full text is saved to `.omc/artifacts/mermaid/<hash>.txt`, and the last line of the result gives that path. The header line of the diagram must stand alone: `graph LR; A --> B` is rejected, `graph LR` followed by a newline is accepted.

## GitHub

Opt-in group `github`, see [Enabling Tool Groups](#enabling-tool-groups). It reads GitHub issues, pull requests and pull request diffs through the `gh` CLI, and keeps the views for a while.

### Tool

#### `github_view`

Reads an issue (`kind: "issue"`), a pull request (`kind: "pr"`) or the diff of a pull request (`kind: "pr-diff"`). `repo` is `owner/name`; without it, the repository of the working directory is used. With `comments: true`, an issue or a pull request also brings its comments, and a pull request its inline review comments. `refresh: true` skips the stored view.

The first line of the result says whether the view was fetched now (`Fetched live`), read from memory (`Cached: <age>`), or read from memory and refreshed in the background (`refreshing in background`). The rest is GitHub text, framed as untrusted data, and is cut to 40 KB.

Views are stored as files with mode `0600` in `github-cache/` under `CLAUDE_PLUGIN_DATA`, or under the OMC state directory outside a plugin. The key includes a hash of the gh credentials (`GH_TOKEN`, `GITHUB_TOKEN`, the enterprise variants and the gh `hosts.yml`), so a view read with one account is not returned for another. Without any of these, nothing is stored.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_GITHUB_CACHE_SOFT_TTL_SEC` | `300` | Seconds a stored view is returned without a refresh. An older view is returned and refreshed in the background. |
| `OMC_GITHUB_CACHE_HARD_TTL_SEC` | `604800` | Seconds after which a stored view is not used any more; the next read fetches it again, and the sweep removes it (at most once an hour). |

## Code Index

Search and structure of the project code, answered from an index at `<omcRoot>/state/code-index/index.sqlite`. Opt-in group `code`: `OMC_ENABLE_TOOLS=code` registers the nine `code_*` tools. Before each answer the index is refreshed: a file whose mtime or size changed is parsed again in the tool worker, in batches of 200. The files are those git lists (tracked and untracked, not ignored), up to 1 MB each; binary files are skipped. Definitions come from the symbol rules of `src/lib/symbol-extract.ts`; any other text file is cut into 40-line windows. Each result has an `epistemic` field: `name-match` when a definition name matches the request or the symbol, `text` when only text does. Call edges match identifiers by name, so `ambiguous: true` means several definitions share the name. Answers are JSON capped to 24 KB and marked as untrusted data.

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

With `OMC_CODE_POINTERS=1`, the `UserPromptSubmit` hook adds up to three definitions that a task prompt most likely means, as an `Index pointers for this prompt` block with `path:start-end name` lines. The request is the prompt without `<task>` and `<issue>` wrappers and without sentences about how to work; secrets are written as `[redacted]`. A prompt without an action word, a low-confidence match (a second candidate within one matched word) and a block that is not ready within 2.5 seconds give no block. The block only points; it never asks for an edit.

With `OMC_CODE_POINTERS_AGENTS=1`, the `PreToolUse` hook for `Agent` and `Task` adds the same block to the subagent prompt through `updatedInput`. That hook sets `permissionDecision` to `allow` for the call, so the subagent prompt is not shown for approval.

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
| `code` | `code_search`, `code_enclosing`, `code_callers`, `code_callees`, `code_impact`, `code_tests_for`, `code_test_gate`, `code_history`, `code_diagram` |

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
| `repo-map` | `repo_map` |
| `semantic` | `semantic_search` |
| `interop` | interop tools of the in-process server (registered with `OMC_INTEROP_TOOLS_ENABLED=1`) |

The opt-in groups of [Enabling Tool Groups](#enabling-tool-groups) accept the same names here, and this setting wins over `OMC_ENABLE_TOOLS`.

The exported `allCustomTools` aggregate is not filtered by `OMC_DISABLE_TOOLS`.
