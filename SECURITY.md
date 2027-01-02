# Security Guide

This document describes the security configuration and deployment guidelines for oh-my-claudecode (OMC).

## Quick Start: Strict Mode

Enable all security features with a single environment variable:

```bash
export OMC_SECURITY=strict
```

This enables:
- Tool path restriction (AST tools confined to project root)
- Python REPL sandbox (dangerous modules/builtins blocked)
- Project skill disable (project skills are not used, and their MCP servers are not started)
- Remote MCP disable (Exa and Context7 not started; remote MCP servers of skills refused)
- External LLM disable (non-Claude workers, media generation, vision, and remote Jev and embedding endpoints refused; see below)
- Auto-update disable (prevents unverified version installs)
- Hard max iterations for persistent modes (200 cap)

## Configuration

### Environment Variable

| Variable | Values | Description |
|----------|--------|-------------|
| `OMC_SECURITY` | `strict` | Enables all security features |
| `OMC_SECURITY` | unset / other | Per-feature defaults apply (all off) |

### Config File

Granular overrides via `~/.config/claude-omc/config.jsonc` (user) or `.claude/omc.jsonc` (project). A project file can only tighten user settings; it cannot switch off a protection the user enabled:

```jsonc
{
  "security": {
    "restrictToolPaths": true,
    "pythonSandbox": true,
    "disableRemoteMcp": true,
    "disableExternalLLM": true,
    "disableAutoUpdate": true,
    "hardMaxIterations": 200
  }
}
```

### Where a switch is read

- The user config file (`claude-omc/config.jsonc` in the config directory) applies to every command and hook.
- A project file (`.claude/omc.jsonc`) applies to the directory it is read from, as the next sentences say for each kind of check. The TypeScript checks (`getSecurityConfig()`) read the process working directory. The scripts (`scripts/lib/external-llm.mjs`) also read `CLAUDE_PROJECT_DIR` and the working directory of the hook payload, and the project file at the root of the git checkout each of them lies in (the nearest directory with a `.git` entry above it, found without starting git). A project file in any other directory is not read.
- `OMC_SECURITY` is read from the process environment. An `env` block in `settings.json` reaches the processes that Claude Code starts (hooks and tools). `omc jev status` and `omc doctor jev` also read `OMC_SECURITY` from that block (`src/hooks/jev/live-state.ts`), so a value set only there counts for them. The other `omc` commands read `OMC_SECURITY` from the user's `settings.json` too (`src/cli/settings-env.ts`), unless the shell sets it. Set the switch in the user config file, which every command reads.
- A change needs a restart of the process that reads it. A process keeps the security config it read first (`getSecurityConfig()` caches it), so a long-running MCP server keeps its old value. The local Jev server (`scripts/jev-local-server.mjs`) checks `disableExternalLLM` once, at start.

### Precedence

- **Strict mode**: Config file can only **tighten** security, never relax it. Boolean flags use `||` (true stays true), `hardMaxIterations` uses `Math.min` (only decreases).
- **Non-strict mode**: User config file overrides defaults freely. Project config file (`.claude/omc.jsonc`) can only tighten: a boolean flag applies only when `true`, and `hardMaxIterations` applies only when it is a positive value below the current cap.

## Security Features

### Tool Path Restriction (`restrictToolPaths`)

With the setting on, `ast_grep_search`, `ast_grep_replace` and the file arguments of the tools that resolve files through `resolveToolFile` (`src/tools/tool-output.ts`) are confined to the project root.

### Python REPL Sandbox (`pythonSandbox`)

With `pythonSandbox` (or `OMC_SECURITY=strict`), `research_exec` refuses to run, so Python code goes through `python_repl`. The `python_repl` bridge (`src/tools/python-repl/gyoshu_bridge.py`) restricts the code it runs whatever the setting:

- import statements are refused before the code runs, and imports fail with `ImportError` at run time;
- attribute names that start with `__` are refused;
- builtins come from an allowlist, and the names in `SANDBOX_BLOCKED_BUILTINS` (among them `open`, `exec`, `eval`, `compile`, `getattr`, `setattr` and `type`) are never available.

> Note: These restrictions are defense-in-depth, not an OS sandbox. OS-level process isolation is recommended for untrusted code execution.

### Remote MCP Disable (`disableRemoteMcp`)

Set in the user config, in a project file (for its own directory, see above), or with `OMC_SECURITY=strict`. Effects:

- `createOmcSession` (used by `omc serve`, ACP and the SDK session) does not start the Exa and Context7 MCP servers, and drops their entries from the allowed tools.
- A skill MCP server of type `http` or `sse` is refused before any connection is made. A `stdio` skill server still starts. This check reads the user config and the project file of the process directory.
- `omc mcp add` (Smithery servers) and `omc mcp call` (remote URLs) are refused.
- Not covered: MCP servers that Claude Code loads from its own settings or from `.mcp.json`; OMC does not read them for this switch. `web_search` is not an MCP server and is not covered either.

### Project Skills Disable (`disableProjectSkills`)

Set in the user config, in the project file (where it can only be `true`), or with `OMC_SECURITY=strict`. A `true` in the user config stays in force whatever the project file says. Effects:

- Learned skills: project skills in `.omc/skills` and `.agents/skills` are not matched by the skill injector. The skill tools do not load them: `load_omc_skills_local` and `list_omc_skills` give the reason. User skills keep working.
- Skill MCP servers: project skills in `.omc/skills` and `.claude/skills` are not used, even with `OMC_TRUST_PROJECT_TOOLS=1`. The error names `disableProjectSkills`.
- `OMC_TRUST_PROJECT_SKILLS=0` is a separate switch. It stops the matching of project skills and their MCP servers, but `list_omc_skills` still lists them.

### External LLM Disable (`disableExternalLLM`)

Set in the user config, in the project file `.claude/omc.jsonc`, or with `OMC_SECURITY=strict`. Only Claude is allowed as a worker or provider. The switch is checked in these places:

- Team workers: any worker CLI other than `claude` is refused by `getContract()` (`src/team/model-contract.ts`), so `omc team N:<provider>` fails with `External LLM provider "<provider>" is blocked by security policy (disableExternalLLM)`. The providers named in the other entries (for example Codex, Gemini and Grok) are refused the same way.
- `omc ask <provider>`, `omc interop` (it starts Codex), `omc infer`, `omc council` (non-Claude seats), `aside exec|mcp|repl`, `omc acp run|spawn|doctor` and the `acp_run` tool (every ACP alias except `claude`). For ACP the project file of the `--cwd` directory counts too. `omc infer`, the semantic embedder and Jev read the project file at the git top level of the process directory (the directory itself outside git), so a switch set in a checkout's `.claude/omc.jsonc` also covers a session started in one of its subdirectories. The other checks of this item read the user config and the project file of the process directory; the scripts among them also read the checkout root of their directories, as described above.
- Media: `generate_image`, `generate_music`, `video_generate`, every TTS provider (each one is skipped), `vision_describe`, `x_search`, realtime voice mode, and the `Read` hook of `OMC_VISION_BRIDGE` (the result is kept and no file is sent).
- Memory recall judge and reranker (`OMC_MEMORY_JUDGE_URL`, `OMC_MEMORY_RERANK_URL`): an address other than a literal `127.0.0.1` or `[::1]` gets no request; the recall hook then works as if the address were not set. `localhost` counts as remote here. Memory recall and the memory index read the project file of the working directory and of the project root.
- Memory: the claude-mem context endpoint makes no request, also at a loopback address. A generic external memory service (`OMC_MEMORY_EXTERNAL_CONFIG`) is searched by the recall hook only at a literal loopback address, and its `external_memory_*` tools are registered only at a literal loopback address. Those tools read the switch at each call, from the user config and from the project files of the working directory, of its project root and of `CLAUDE_PROJECT_DIR`, so a call made after the switch was written is refused without a request. The remote event spool (`OMC_MEMORY_REMOTE_INGEST`) queues and sends nothing; `omc memory publish` keeps only the Obsidian sink.
- Memory import: `omc memory import --from mem0` and `--from supermemory` send no request and write nothing, dry run included, when `security.disableExternalLLM` is set in the git checkout the command runs in, or in the project file of the state anchor of the `--project` directory (the root of the git checkout that holds it, the superproject for a submodule unless `OMC_STATE_DIR` is set; the directory itself outside git), or in the user config (`src/features/memory-bundle/provider-import.ts`). `--from gbrain` is refused under the same switch, a preview included, before any `gbrain` command starts (`importGbrainPages` in `src/features/memory-bundle/gbrain-import.ts`).
- Jev (`scripts/lib/jev-profile.mjs`): a remote endpoint gets no key, so Jev is off, and `omc jev status` gives the reason `external_llm_disabled`. That reason needs the switch in the process environment, in the `env` block of `settings.json`, or in a config file; `omc jev status` and `omc doctor jev` read the `env` block too (`src/hooks/jev/live-state.ts`). The default endpoint is remote. Only the literal addresses `127.0.0.1` and `[::1]` count as local here: `localhost` counts as remote. The local Jev server (`scripts/jev-local-server.mjs`) is different: it refuses an `OMC_JEV_LOCAL_BACKEND` that is not local, and there `localhost` is accepted.
- Embeddings (`OMC_EMBED_URL`): a URL that is not `127.0.0.1` or `[::1]` is not configured, so memory search uses words only, and `omc infer embed` and the semantic embedder refuse. `localhost` counts as remote here.
- Background model: with `OMC_BACKGROUND_BACKEND=endpoint` (used by the auto-memory pipeline), a remote endpoint profile is refused and `localhost`, `127.0.0.1` and `[::1]` profiles are allowed. A remote fallback profile is skipped, not refused, when the primary is local. The default backend (`claude`, a `claude` child process) is not covered by this switch.
- `web_search` with Perplexity: Perplexity reads the switch and is refused in both forms (the Search API with `PERPLEXITY_API_KEY`, and OpenRouter with `perplexity/sonar`).
- Speech recognition (`OMC_VOICE_STT_URL`): an address other than `127.0.0.1` or `[::1]` gets no recording, and the local recognizers, where a feature has them, still run. `localhost` counts as remote here. A command in `OMC_VOICE_STT_CMD` is not checked and may send the recording itself. Setting the switch takes effect with the next recording. The project file is read from the directory of the session and from every folder above it.

Not covered by this switch:

- `web_search`: Brave, Exa, Tavily, SearXNG and explicitly selected Context.dev do not read the switch.
- The default background `claude` backend described above.
- The provider tools under `scripts/provider/` and the `offload_task` tool, which runs `scripts/provider/provider-offload.cjs`. They run with the switch on too; most of them call the endpoint that a profile in `providers.jsonc` names.

The list above is what the code checks. It is not a guarantee that every outgoing request is covered; check the code before you rely on the switch for a specific call.

`OMC_SECURITY=strict` sets this switch on.

> **Auto-approval risk class.** Headless CLI workers launch with auto-approve flags so they can run unattended: Codex uses `--dangerously-bypass-approvals-and-sandbox`, Gemini uses `--approval-mode yolo`, and Grok uses `--always-approve`. All three auto-approve the worker's own tool calls — treat them as the same risk class as Claude's `--dangerously-skip-permissions`. The resolved CLI binary path is checked against a trusted-prefix allowlist — `/usr/local/bin`, `/usr/bin`, `/opt/homebrew/`, `~/.local/bin`, `~/.nvm/`, `~/.cargo/bin`, and the Grok-specific `~/.grok/bin` (extend via `OMC_TRUSTED_CLI_DIRS`); the check is directory-boundary safe, so a sibling like `~/.grok/bin-evil` is not treated as trusted. A binary resolving outside the allowlist logs a security **warning** (advisory, not a hard block); only temp/shared-memory locations (`/tmp`, `/var/tmp`, `/dev/shm`) and relative paths are hard-rejected. Use `OMC_SECURITY=strict` (or `"disableExternalLLM": true`) to disable the external providers listed above as covered, including Grok, in untrusted environments.

### Worker Sandbox (`OMC_SANDBOX_MODE`)

With `OMC_SANDBOX_MODE` set, a team worker whose CLI cannot enforce that sandbox refuses to start with an error naming the CLI and the mode; only Codex enforces it. Under `workspace-write`, Codex may write to its working directory and, when the team state directory lies outside it, to that directory (granted with `--add-dir`). No git directory is granted, so a worker cannot commit from its sandbox. With auto-merge, the leader process commits the worker's pending work from a poller (Codex has no commit hook); without auto-merge nothing commits it, and the work stays in the worker's worktree for the leader or the user. A team that combines `OMC_SANDBOX_MODE=workspace-write` with `OMC_TEAM_PR_FLOW=1` or `OMC_TEAM_STACK_BASE=1` refuses to start a Codex worker that gets a worktree, with an error naming the switches.

### Auto-Update Disable (`disableAutoUpdate`)

Overrides `silentAutoUpdate` in OMC config. When enabled, `isSilentAutoUpdateEnabled()` always returns `false` regardless of user config, preventing unverified npm package installs.

### Hard Max Iterations (`hardMaxIterations`)

Caps the number of iterations in persistent modes (ralph, autopilot, ultrawork). Default: 500 (non-strict), 200 (strict). Prevents runaway loops.

## Recommended Deployment Configuration

### For internal/enterprise deployment:

```bash
# Environment
export OMC_SECURITY=strict
```

```jsonc
// .claude/omc.jsonc
{
  "security": {
    "restrictToolPaths": true,
    "pythonSandbox": true,
    "disableRemoteMcp": true,
    "disableExternalLLM": true,
    "disableAutoUpdate": true,
    "hardMaxIterations": 200
  }
}
```

### Additional operational guidelines:

- Use only approved LLM APIs and AI gateways
- Use only approved MCP servers
- Do not set `"permission": {"*": "allow"}` in Claude Code settings; prefer `"ask"` mode
- Avoid hook commands (`hook.command`) — they execute with `shell: true`
- Minimize sensitive environment variables (API keys, tokens) — MCP processes inherit them
- Install OMC manually (`oh-my-claudecode install`), not via agent
- Pin to a verified version with `"disableAutoUpdate": true`
- Clone repositories only from trusted sources — `.mcp.json` files are auto-loaded by Claude Code

## Known Limitations

These are structural characteristics that cannot be fully resolved by configuration:

| Limitation | Severity | Mitigation |
|------------|----------|------------|
| Switches are checked only at the call sites that read them | Medium | The External LLM section lists the checked and the uncovered calls; check the code for a specific call before you rely on a switch |
| No OS-level process sandbox | Medium | The Python restrictions are defense-in-depth; recommend OS-level isolation for untrusted code |
| No security boundary between agents | Medium | Agents share filesystem and MCP access; env vars are allowlisted for worker processes |
| Background agent monitoring gap | Low | Users cannot watch all parallel agents in team mode; operational acceptance |

## Reporting Security Issues

If you discover a security vulnerability, please report it via [GitHub Issues](https://github.com/Yeachan-Heo/oh-my-claudecode/issues) with the `security` label.
