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

## Secrets (opt-in group `secrets`)

Secrets kept outside the conversation. The agent asks for a secret by name; the person types the value on a terminal with `omc secret set NAME`, which does not echo it. The agent gets metadata only. The group is off by default: set `OMC_ENABLE_TOOLS=secrets` to enable the tools and the `omc secret` commands, and the hook substitution. The store is `~/.omc/secrets/store.json` (or `$OMC_HOME/secrets/store.json`), mode 0600 in a 0700 directory, written atomically.

No tool here takes or returns a value.

#### `secret_request`

Ask for a secret by `name` with a one-line `reason` and optional `allowedHosts`. Replies `pending` with the command the person runs (`omc secret set NAME`), or `stored` with the metadata when the value is already there. The `reason` is one line of at most 500 characters.

#### `secret_list`

List the stored secrets: name, kind, allowed hosts and update time.

#### `secret_delete`

Delete a stored secret by `name`.

A subagent cannot call `secret_request`: the PreToolUse hook refuses it while the group is enabled. Name validation: `^[A-Z][A-Z0-9_]{1,63}$`.

CLI: `omc secret set NAME [--kind protected|env] [--host HOST]... [--value-file FILE]`, `omc secret list`, `omc secret delete NAME`. `set` reads the value from the terminal unless `--value-file` is given. `protected` is the default kind.

### Kinds

- `env`: a plain value. The hook replaces `{{omc-secret:NAME}}` in a Bash command with `"$(omc secret get NAME --nonce N)"`. The nonce is one use and valid for 60 seconds. A command the model writes with `omc secret get` is refused. The host check reads the text of the command: every `http(s)://host` in it must be in `allowedHosts`, and at least one must be there. It is a guard, not a sandbox.
- `protected`: the command runs as `omc secret proxy --names NAME -- bash -c '<command>'`. The command sees `NAME=__omc_secret_NAME__`, never the value. `omc secret proxy` starts an egress proxy on `127.0.0.1` for that one command. The proxy ends TLS with a leaf certificate from a local CA in `~/.omc/secrets/ca/` (made with `openssl`), and puts the value into headers and bodies only for a host in `allowedHosts`. Any other host gets 403. Each decision is one row in `~/.omc/secrets/egress.jsonl` with names and hosts, never a value. The command's environment trusts the CA through `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS`.

`omc secret proxy doctor` checks `openssl`, the CA certificate and the system CA bundle. Protected secrets need openssl and a system CA bundle; `env` secrets need neither.

Limits: the hook rewrite runs only for Claude Code Bash calls, not in auto permission mode (an input changed without a decision may be rejected there, which fails closed). A marker inside single quotes is not expanded. `protected` secrets are not reachable by a command that does not go through the proxy.

### Masking

While the group is on, the value of every stored secret and its base64, base64url, hex and URL-encoded forms are replaced with `[REDACTED]` in the output of tools (PostToolUse). Values shorter than four characters are not masked. `OMC_REDACT_TOOL_OUTPUT=1` adds the credential patterns on top.

### Owner probe

`OMC_SECRETS_PROBE=1` makes the standalone server record the capabilities that the client declares at initialize, in `~/.omc/state/secret-probe.json`. `node scripts/secret-probe.mjs capabilities` prints the record. `node scripts/secret-probe.mjs transcript FILE VALUE` counts how often a probe value appears in a session transcript. The probe needs a logged-in Claude Code session and is run by the owner.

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
## Provider Effects

`effect_commit` sends one protected external effect (for example a release or a merge) to a provider command. The provider checks its current policy, then performs the effect or refuses it, and returns a receipt. The journal in `.omc/state/effects/` keeps one record per effect id. It holds the provider's receipt and hashes only, never the arguments.

Set `OMC_ENABLE_TOOLS=effect`, `OMC_EFFECT_ACCEPT=1` and `OMC_EFFECT_PROVIDER_CMD` to the provider command. The command reads one JSON request on stdin: `{"op":"describe"}`, `{"op":"accept","effect_id","binding"}` or `{"op":"query","effect_id","binding"}`. It writes one JSON answer on stdout. Its standard error is not read.

#### `effect_commit`

Arguments: `effect_kind` (lowercase, for example `release`), `effect_id` (unique per effect) and `args` (the effect's arguments, bound to the id and the session). A repeated call with the same id and arguments returns the stored decision without calling the provider. The same id with other arguments is refused as `binding_conflict`. When the provider does not confirm a call, the record stays `outcome_unknown`: a retry asks the provider with `query` and never sends `accept` again.

The owner settles an unconfirmed effect from a terminal with `omc effect resolve <effect_id> --accepted` or `--rejected`. The command refuses to run without a terminal.

With `OMC_EFFECT_ACCEPT=1`, the PreToolUse hook refuses a direct call that performs a protected effect. The rules are in `.omc/effect-accept.json`, a JSON array of `{"tool", "match", "effect_kind", "require"}` objects. A call is covered when its tool name equals `tool` and `match` occurs in one of its string values; `*` covers every input of the tool. `require` is `strict` (the provider must declare `strict_provider_acceptance_v0`) or `explicit_no_blind_retry` (the rule also needs `owner_authorization_ref`, and the provider must declare `explicit_no_blind_retry_v0`). Without the declared guarantee the effect is refused before it is sent. Write, Edit and Bash calls that touch the rules file are refused, so the model cannot change its own rules. An invalid rules file refuses shell and MCP calls until it is fixed.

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
| `acp` | `acp_run` (also needs `OMC_ACP=1`) |
| `mem` | `mem_search`, `mem_timeline`, `mem_get` |
| `effect` | `effect_commit` |
| `a2a` | `a2a_send`, `a2a_status`, `a2a_cancel` (also needs `OMC_A2A=1`) |

## A2A send and the protected channel

`a2a_send` sends one message to a peer accepted with `omc a2a peers accept`, and returns its reply framed as untrusted text. Peers run `omc a2a serve` (loopback only, with `OMC_A2A=1` and `OMC_A2A_PEERS=1`).

With an `idempotency_key`, `a2a_send` records the send in the effect journal and sends at most once per key: a replay returns the stored task without sending, and a key used with another text is refused. A send with no recorded task is not sent again; its outcome stays unknown. `a2a_status` and `a2a_cancel` take the `agent` (a peer or a registry agent) and the key. `a2a_status` reads the task and sends nothing. `a2a_cancel` reports a task canceled only after a read shows that state.

Set `OMC_A2A_GUARD=1` on both instances to turn on the protected channel. The message and the reply then travel as sealed envelopes (X25519, HKDF-SHA256, AES-256-GCM), and the guard checks each message in both directions: a secret scan, then an isolated `claude -p` run that answers allow or block. An outgoing message the guard does not pass is not sent. An incoming one is held for the owner. The guard fails closed. Accepting a peer prints a fingerprint of both instances' keys to compare outside the channel.

## ACP provider keys

With `OMC_ENABLE_TOOLS=secrets`, an ACP adapter gets its provider key from the secrets store: `ANTHROPIC_API_KEY` for `claude`, `OPENAI_API_KEY` for `codex`, `GEMINI_API_KEY` for `gemini`, `OPENCODE_API_KEY` for `opencode`. The store entry must be an `env` entry named like the variable, and only that provider's adapter receives it. `omc acp doctor` reports a login file of an adapter and notes that the login takes precedence over the key.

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
| `acp` | `acp_run` |
| `secrets` | all `secret_*` tools |
| `mem` | all `mem_*` tools |
| `effect` | `effect_commit` |
| `a2a` | `a2a_send`, `a2a_status`, `a2a_cancel` |

The opt-in groups of [Enabling Tool Groups](#enabling-tool-groups) accept the same names here, and this setting wins over `OMC_ENABLE_TOOLS`.

The exported `allCustomTools` aggregate is not filtered by `OMC_DISABLE_TOOLS`.
