# Getting Started

> Quick start guide: from installation to your first OMC session.

If you're new to Oh My ClaudeCode (OMC), follow the steps below in order.

1. [Installation](#installation) - Install the OMC plugin and run initial setup
2. [First Session](#first-session) - Run your first task with autopilot
3. [Configuration](#configuration) - Customize settings and agent models per project

### What this guide covers

- How to install the OMC plugin
- Running your first autopilot session and understanding the flow
- Configuring per-user and per-project settings

### Prerequisites

- [Claude Code](https://docs.anthropic.com/claude-code) must be installed
- Claude Max/Pro subscription or an Anthropic API key is required
- [Node.js](https://nodejs.org/) 20, 22, 23, 24, 25, or 26 (see `engines` in `package.json`)
- `jq` (needed by `/omc-setup`)
- `git`: run inside a git repository, or in a directory with an `.omc-workspace` marker; without one, SessionStart skips its state setup

---

## Installation

OMC ships two surfaces and they are designed to coexist:

| Surface | What you get | Recommended install |
|---|---|---|
| **Claude Code plugin** (`oh-my-claudecode@omc`) | In-session skills, agents, hooks, statusline, MCP servers — the `/oh-my-claudecode:autopilot`, `/oh-my-claudecode:ralph`, `/oh-my-claudecode:execute`, and `/oh-my-claudecode:team` slash commands | Marketplace plugin install (Step 1–2 below) |
| **Terminal CLI** (`omc` binary, package `oh-my-claude-sisyphus`) | Shell commands: `omc setup`, `omc update`, `omc team`, `omc ask`, and a hard-deprecated `omc autoresearch` shim | `npm i -g oh-my-claude-sisyphus@latest` |

Most users want **both**: the plugin for the in-session experience, and the npm CLI for shell-side automation and updates. Running them in parallel is fully supported — `omc update` and `omc setup` are idempotent and detect the plugin install to avoid duplicating in-session skills (#2252).

> Older versions of this doc said OMC was "plugin-only". That was incorrect: the `omc` CLI is the canonical entry point for `omc setup`/`omc update` and is published on npm as `oh-my-claude-sisyphus`. See the [Quick Start in README.md](../README.md#quick-start) for the same two-path layout.

### Step 1: Add the marketplace source

Run the following command inside Claude Code:

```bash
/plugin marketplace add https://github.com/Yeachan-Heo/oh-my-claudecode
```

### Step 2: Install the plugin

After adding the marketplace, install the plugin:

```bash
/plugin install oh-my-claudecode
```

### Step 2b (optional but recommended): install the terminal CLI

If you want `omc setup`, `omc update`, `omc team`, `omc ask`, etc. on your shell:

```bash
npm i -g oh-my-claude-sisyphus@latest
```

npm may print a `deprecated prebuild-install@7.1.3` warning during this install; it does not mean the install failed. See [REFERENCE.md](./REFERENCE.md#terminal-cli).

Both can be installed at the same time. The CLI auto-detects the plugin install and will not double-register skills under `~/.claude/skills/` (if you previously hit the duplicate-skill bug, run `omc update` once on 5.3.0+ — it self-heals leftover standalone skills that the plugin now provides via `prunePluginDuplicateSkills`).

### Step 3: Run initial setup

After installation, run this in Claude Code:

```bash
/oh-my-claudecode:omc-setup
```

### Prerequisites summary

| Item | Requirement |
|------|-------------|
| Claude Code | Must be installed |
| Authentication | Claude Max/Pro subscription or `ANTHROPIC_API_KEY` environment variable |
| Node.js | 20, 22, 23, 24, 25, or 26 (see `engines` in `package.json`) |
| jq | Needed by `/omc-setup` |
| git | Run inside a git repository, or in a directory with an `.omc-workspace` marker |

### Choosing a setup scope

#### Project-scoped setup (recommended)

Applies OMC only to the current project:

```bash
/oh-my-claudecode:omc-setup --local
```

- Settings are saved to `./.claude/CLAUDE.md`
- No effect on other projects
- Existing global `CLAUDE.md` is preserved

#### Global setup

Applies OMC to all Claude Code sessions:

```bash
/oh-my-claudecode:omc-setup
```

- Settings are saved to `~/.claude/CLAUDE.md`
- Applied across all projects

> ⚠️ **Warning:** Global setup now asks explicitly before changing your base `~/.claude/CLAUDE.md`. The default choice is still overwrite. If you choose preserve mode instead, plain `claude` stays on your base config and `omc` force-loads the OMC companion config.

### Verifying the installation

To confirm everything is working, run the diagnostics tool:

```bash
/oh-my-claudecode:omc-doctor
```

This checks the following:

- Dependency installation status
- Configuration file errors
- Hook installation status
- Agent availability
- Skill registration status

### Running from a local checkout

If you're developing OMC or want to test unreleased features from a specific branch, you can launch Claude Code with your local checkout as the plugin:

```bash
omc --plugin-dir /path/to/oh-my-claudecode setup --plugin-dir-mode
```

This loads agents, skills, and commands directly from your checkout without copying them to `~/.claude/`. For detailed instructions and alternative flows, see [LOCAL_PLUGIN_INSTALL.md](./LOCAL_PLUGIN_INSTALL.md). For a complete decision matrix of plugin-dir flags and modes, see the [Plugin directory flags section in REFERENCE.md](./REFERENCE.md#plugin-directory-flags).

### Platform support

| Platform | Installation | Hook type |
|----------|--------------|-----------|
| macOS | Claude Code Plugin | Bash (.sh) |
| Linux | Claude Code Plugin | Bash (.sh) |
| Windows | WSL2 recommended | Node.js (.mjs) |

> ℹ️ **Note:** Native Windows support is experimental. For tmux-backed Team workers, OMC checks for a tmux-compatible binary first; native [psmux](https://github.com/psmux/psmux) is supported for PowerShell 7+ users who want visible Claude Code teammate panes in interactive team workflows. WSL2 remains the fallback when no compatible tmux is available or native Windows behavior is insufficient. psmux does not force worktree agents, non-interactive/print-mode agents, or model-selected in-process agents into visible panes.

### Updates

OMC automatically checks for updates every 24 hours. To update manually, re-run the plugin install command.

> ⚠️ **Warning:** After a plugin update, run `/oh-my-claudecode:omc-setup` again to apply the latest configuration.

### Uninstalling

Run `bash <plugin root>/scripts/uninstall.sh` first and answer `y` at its prompt, because `/plugin uninstall` alone leaves OMC's settings.json entries, HUD statusLine and CLAUDE.md block in place (`<plugin root>` is the plugin's install directory, the one that contains `scripts/`). The script deletes `.omc-config.json`, your OMC settings, without a backup: copy that file first if you plan to reinstall. The file stays only when a `find-node.sh` launcher remains in the `hud/` or `hooks/` folder of the config directory.

```bash
/plugin uninstall oh-my-claudecode@oh-my-claudecode
```

---

## First Session

Once OMC is installed, run your first task immediately. Open Claude Code and type:

```bash
autopilot build me a hello world app
```

That single line is enough for OMC to run the full development pipeline automatically.

### What happens

When OMC detects the `autopilot` magic keyword, it starts a 5-stage pipeline:

### Stage 1: Expansion

The `analyst` and `architect` agents analyze the idea, clarify requirements, and produce a technical specification.

### Stage 2: Planning

The `planner` agent creates an execution plan. The `critic` agent reviews the plan and identifies gaps.

### Stage 3: Execution

The `executor` agent writes the code. Multiple agents work in parallel when needed.

### Stage 4: QA

Verifies that the build succeeds and tests pass. Automatically fixes failures and re-verifies.

### Stage 5: Validation

Specialist agents perform a final review of functionality, security, and code quality. Work is complete once all pass.

### HUD status display

While work is in progress, you can monitor the current state in the Claude Code status bar (HUD):

```
[OMC] autopilot:execution | agents:3 | todos:2/5 | ctx:45%
```

| Field | Meaning |
|-------|---------|
| `autopilot:execution` | Current stage within the autopilot pipeline |
| `agents:3` | Number of currently active agents |
| `todos:2/5` | Completed tasks / total tasks |
| `ctx:45%` | Context window usage percentage |

To configure the HUD display, run:

```bash
/oh-my-claudecode:hud setup
```

### Starting smaller

If autopilot feels too large, start with a focused skill:

```bash
# Code analysis
analyze why this test is failing

# File search
deepsearch for files that handle authentication

# Approved implementation task
/oh-my-claudecode:execute add a health check endpoint
```

These surfaces invoke focused work without running the full autopilot pipeline. Use `/oh-my-claudecode:team` when the task needs parallel agents.

### Next steps

- [Configuration](#configuration) - Adjust agent models and features for your project
- [Architecture](./ARCHITECTURE.md) - Understand the relationship between agents, skills, and hooks

---

## Configuration

OMC supports two levels of configuration files.

| Scope | File path | Purpose |
|-------|-----------|---------|
| User (global) | `~/.config/claude-omc/config.jsonc` | Applied to all projects |
| Project | `.claude/omc.jsonc` | Applied to current project only |

#### Editor completion

The config files can name a JSON schema, so the editor suggests keys and marks wrong ones. `omc config --add-schema` adds the key for you:

```bash
omc config --add-schema            # user config
omc config --add-schema --project  # project config (.claude/omc.jsonc)
```

The command creates a missing file with only the `$schema` key, leaves the file's comments and other keys as they are, and does nothing when `$schema` is already set. In a repository, `--project` writes to the root `.claude/omc.jsonc` unless the current directory already has one.

To add the key by hand, put it at the top of the file:

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/Yeachan-Heo/oh-my-claudecode/main/docs/schemas/omc.schema.json"
}
```

OMC does not read `$schema`; it only tells the editor which schema to use. The schema describes the `main` branch, so a released version may differ from it.

VS Code downloads a schema only from a trusted domain. The first time it asks, choose "Configure Trusted Domains", or add this to your VS Code settings:

```json
"json.schemaDownload.trustedDomains": {
  "https://raw.githubusercontent.com/Yeachan-Heo/oh-my-claudecode/": true
}
```

> ⚠️ **Warning:** The configuration file format is JSONC (JSON with comments support). It is not a TypeScript config file (`omc.config.ts`).

### Configuration priority

When settings exist from multiple sources, they are merged in the following order (lower entries take precedence):

```
Defaults → User config (~/.config/claude-omc/config.jsonc)
         → Project config (.claude/omc.jsonc)
         → Environment variables
```

### Basic configuration structure

```jsonc
{
  // Per-agent model assignments
  "agents": {
    "explore": { "model": "haiku" },
    "executor": { "model": "sonnet" },
    "architect": { "model": "opus" }
  },

  // Feature toggles
  "features": {
    "lspTools": true,
    "astTools": true
  },

  // Optional prompt-level company context contract
  "companyContext": {
    "tool": "mcp__vendor__get_company_context",
    "onError": "warn"
  }
}
```

### Startup codebase map

In the Claude Code plugin, session start adds a codebase map only when the user config file (`~/.config/claude-omc/config.jsonc`) sets `startupCodebaseMap`; without that key the start is unchanged, and standalone installs never build the map. A `startupCodebaseMap` in `.claude/omc.jsonc` does not start the map.

### Company context via MCP

If your organization exposes internal guidance through a custom MCP server, configure the selected tool in OMC's standard config files:

```jsonc
{
  "companyContext": {
    "tool": "mcp__vendor__get_company_context",
    "onError": "warn"
  }
}
```

- Register the MCP server itself through the normal Claude/OMC MCP setup flow.
- `tool` is the full MCP tool name.
- `onError` controls prompt-level fallback: `warn` (default), `silent`, or `fail`.

This is an advisory workflow contract, not runtime enforcement. See [company-context-interface.md](./company-context-interface.md) for the full contract.

### Overriding agent models

You can change the AI model used by each agent:

```jsonc
{
  "agents": {
    // Upgrade explore agent to a stronger model
    "explore": { "model": "sonnet" },

    // Upgrade executor to opus for complex projects
    "executor": { "model": "opus" },

    // Cost saving: use haiku for documentation writing
    "writer": { "model": "haiku" }
  }
}
```

#### Default model mapping

| Agent | Default model | Role |
|-------|--------------|------|
| `explore` | haiku | Codebase discovery |
| `writer` | haiku | Documentation writing |
| `executor` | sonnet | Code implementation |
| `debugger` | sonnet | Debugging |
| `designer` | sonnet | UI/UX design |
| `verifier` | sonnet | Verification |
| `tracer` | sonnet | Evidence-driven causal tracing |
| `security-reviewer` | sonnet | Security vulnerabilities and trust boundaries |
| `test-engineer` | sonnet | Test strategy and coverage |
| `qa-tester` | sonnet | Interactive CLI/service runtime validation |
| `scientist` | sonnet | Data and statistical analysis |
| `git-master` | sonnet | Git operations and history management |
| `document-specialist` | sonnet | External documentation and API reference lookup |
| `architect` | opus | System design |
| `planner` | opus | Strategic planning |
| `critic` | opus | Plan review |
| `analyst` | opus | Requirements analysis |
| `code-reviewer` | opus | Comprehensive code review |
| `code-simplifier` | opus | Code clarity and simplification |

#### Named model profiles

A profile groups model choices under a name. Define profiles in `modelProfiles`,
then pick one with `omc model-profile <name> --use`; add `--project` to write the choice to the
project config instead (the profile must then be defined in the project config too). For a
single run use `omc launch --model-profile <name>`. `OMC_MODEL_PROFILE=<name>`
selects a profile for the environment. It overrides the `activeModelProfile`
key in the config files, and an unknown name there only warns.

```jsonc
{
  "modelProfiles": {
    "cheap": { "main": "haiku", "agents": { "explore": { "model": "haiku" } } },
    "strong": { "main": "opus", "agents": { "executor": { "model": "opus" } } }
  }
}
```

See `skills/models/SKILL.md` (Profiles) for the selection order and limits.

### Customizing magic keywords

You can customize the supported search, analysis, and deep-reasoning categories via the `magicKeywords` section of `config.jsonc`:

```jsonc
{
  "magicKeywords": {
    // Triggers codebase search mode
    "search": ["grep"],

    // Triggers analysis mode
    "analyze": ["debug"]
  }
}
```

In the hook, a word you list starts its mode only where the hook's own trigger for that mode would. The hook drops a word that is a default of its category, such as `find` or `investigate`, and it has no built-in trigger for `ultrathink`, so the words you list there are its only triggers. The SDK (`createOmcSession().detectKeywords`) uses your list instead of the defaults, so with the example above `investigate` no longer triggers analysis there. To keep the defaults in the SDK too, list them: `"analyze": ["debug", "analyze", "investigate", "examine"]`.

> ℹ️ **Note:** Parallel work is not configured as a magic keyword. Use `/oh-my-claudecode:team` for coordinated agents, or `/oh-my-claudecode:execute` to carry an approved task through verified implementation. Keywords such as `autopilot` and `ralph` are hardcoded in the keyword-detector hook and cannot be changed via config files.

### Model routing configuration

Agents run on the tier pinned in their definition, unless `agents.<name>.model` overrides it. This works in the plugin and in `omc serve` and ACP, not in standalone installs.

`routing.forceInherit` makes agents use the session model. Who reads it, and what happens, depends on the path:

- **SDK path** (`createOmcSession`, `omc serve`, ACP) reads it from the merged config: user and project `omc.jsonc`, `config.jsonc`, and the environment. Agents then take `CLAUDE_MODEL` or `ANTHROPIC_MODEL`; otherwise the first set variable of `OMC_MODEL_MEDIUM`, `CLAUDE_CODE_BEDROCK_SONNET_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, then the same for HIGH (`OMC_MODEL_HIGH`, `CLAUDE_CODE_BEDROCK_OPUS_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`), then LOW. With none of them set it changes nothing, and `agents.<name>.model` still applies. It is turned on automatically for CC Switch / LiteLLM, a custom `ANTHROPIC_BASE_URL`, Bedrock and Vertex AI (`shouldAutoForceInherit` in `src/config/models.ts`, applied in `src/config/loader.ts`). `omc serve` and ACP also load the plugin, so the hook rules below apply there too.
- **Plugin PreToolUse hook** applies forceInherit when `OMC_ROUTING_FORCE_INHERIT=true`, or, unless that variable is `false`, when `routing.forceInherit: true` in either `.omc-config.json` in the Claude config directory or `.omc/config.json` in the working directory. `OMC_ROUTING_FORCE_INHERIT=false` wins over those files. It reads `omc.jsonc`, and the automatic setting for a custom `ANTHROPIC_BASE_URL` or for a session model (the first non-blank of `CLAUDE_MODEL` and `ANTHROPIC_MODEL`) that is not Claude's and not on Bedrock or Vertex, only to skip the group alias: a call without a model then keeps the model of its definition and gets no alias. When it sees the switch, it sets no model: each agent keeps the model in its definition, and `agents.<name>.model` is not applied. It refuses an Agent call whose `model` it cannot resolve for the provider (a tier alias with no `ANTHROPIC_DEFAULT_*_MODEL` or `OMC_SUBAGENT_MODEL`, for example), and a call without a model when the session model carries `[1m]` or the agent's definition names a bare ID that a tier route covers.
- **Jev model-routing**, when enabled, is the exception: a call whose model is `haiku`, `sonnet` or `opus` (its own or from its definition) gets Jev's answer even with forceInherit on, and that answer is not checked against what the provider resolves. A call without a model is asked about only with `OMC_JEV_MODEL_ROUTING_ALL_AGENTS=1` (no model on the call or in its definition), and a call that names another model only with `OMC_JEV_MODEL_ROUTING_NAMED_MODELS=1`; `fable` is a known tier with `OMC_JEV_MODEL_ROUTING_FABLE=1` and is asked without it. Where it is asked, it gets Jev's model answer with forceInherit on only when the provider resolves that tier alias; otherwise it keeps the session model, or the model it names, and Jev's effort still applies.

```jsonc
{
  "routing": {
    // SDK path (omc serve, ACP): agents use the session model where a model variable is set (see above)
    "forceInherit": false
  }
}
```

| Tier | Model | Use case |
|------|-------|----------|
| LOW | haiku | Quick lookups, simple tasks |
| MEDIUM | sonnet | Standard implementation, general tasks |
| HIGH | opus | Architecture, deep analysis |
| — | fable | Claude Fable 5 (above Opus); usable anywhere a tier alias is accepted |

### Session model vs delegated agents (Fable and other models)

The model selected with `/model` applies to the main conversation loop only. Delegated agents (planner, architect, executor, and the rest of the catalog) run on the tier pinned in their agent definition — `opus`, `sonnet`, or `haiku` — regardless of the session model. OMC's hooks cannot observe the `/model` selection; they only see provider environment variables, which is why session-family inheritance is not automatic on standard Anthropic auth.

To run delegated work on a different model, use one of the supported surfaces (the first two are honored by OMC's production `PreToolUse` enforcer; `forceInherit` is described under Model routing configuration above):

- **Per-call**: pass `model` explicitly on the `Task`/`Agent` call (e.g. `model: "fable"`). An explicit model is kept by default; with Jev `model-routing` active, Jev's answer replaces an explicit `haiku`, `sonnet` or `opus`; with `OMC_JEV_MODEL_ROUTING_FABLE=1` it also replaces `fable` (no `OMC_JEV_MODEL_ROUTING_NAMED_MODELS` needed), and with `OMC_JEV_MODEL_ROUTING_NAMED_MODELS=1` also a model such as `fable` (see the section "Model routing: what Jev sees and which calls are asked" of `docs/JEV.md`). With `OMC_JEV_MODEL_ROUTING_MARKER=1`, a first line `use fable` pins the model of one call in either case.
- **Per-agent override**: `"agents": { "planner": { "model": "fable" } }` — precise, applies to a single agent; the resolved tier alias is injected into the Task call automatically in the plugin, unless the hook sees forceInherit (see above).
- **Everything inherits**: `"routing": { "forceInherit": true }` — the "nuclear option"; see the paragraph above for where it applies. The plugin hook reads an `omc.jsonc` value only to skip the group alias, not for its other forceInherit rules.

> ℹ️ `routing.modelAliases` / `OMC_MODEL_ALIAS_OPUS=fable` remaps a tier everywhere it is pinned (e.g. every opus agent resolves to Fable while haiku/sonnet pins stay untouched). It is honored by the SDK-side `enforceModel` API. The plugin hook applies it to `Task` and `Agent` calls that name no model and have no `agents.<name>.model`, unless the hook sees forceInherit. An alias of `inherit` sets no model: the call keeps the model of its agent definition.

### CLAUDE.md configuration

OMC's default behavior is also configured via `CLAUDE.md` files. Running `/oh-my-claudecode:omc-setup` generates this file automatically.

| Scope | File | Description |
|-------|------|-------------|
| Global | `~/.claude/CLAUDE.md` | Shared settings across all projects |
| Project | `.claude/CLAUDE.md` | Per-project context and overrides |

### When to re-run setup

- After initial installation
- After an OMC update (to apply the latest configuration)
- When switching to a different machine
- When starting a new project (use the `--local` option)
