---
name: ask
description: "Process-first advisor routing: ask another AI model (Claude, Codex, Gemini, Grok, Cursor, Muse, Antigravity) for advice or a second opinion."
disable-model-invocation: true
omc-on-demand: true
---

# Ask

Use OMC's canonical advisor skill to route a prompt through the local Claude, Codex, Gemini, Antigravity, Grok, Cursor, or Muse CLI and persist the result as an ask artifact.

## Usage

```bash
/oh-my-claudecode:ask <claude|codex|gemini|antigravity|grok|cursor|muse|copilot|opencode|blackbox|openhands> <question or task>
```

`copilot` is off unless `OMC_COPILOT_CLI=1` is set; without it the request is refused, both through `/oh-my-claudecode:ask` and when the advisor script is run directly.

Examples:

```bash
/oh-my-claudecode:ask codex "review this patch from a security perspective"
/oh-my-claudecode:ask gemini "suggest UX improvements for this flow"
/oh-my-claudecode:ask antigravity "suggest UX improvements for this flow"
/oh-my-claudecode:ask claude "draft an implementation plan for issue #123"
/oh-my-claudecode:ask cursor "apply this implementation plan"
/oh-my-claudecode:ask codex --agent-prompt critic "review this plan"
```

## Routing

**Required execution path — always use this command:**

```bash
omc ask {{ARGUMENTS}}
```

Agent roles analyst, architect, code-reviewer, critic, document-specialist, explore and security-reviewer run read-only by default on claude, codex and gemini; pass `--allow-write` to give them write access.

For an external review of a finished branch, use `omc extragoal review` (see `docs/PROVIDER-WORKERS.md`, section "External review gate") instead of a manual `omc ask`: it fixes the verdict format and the exit codes.

**Do NOT manually construct raw provider CLI commands.** Never run `codex`, `claude`, `gemini`, `agy`, `grok`, `cursor-agent`, `muse`, `opencode`, `blackbox`, or `openhands` directly to fulfill this skill. The `omc ask` wrapper handles correct flag selection, artifact persistence, and provider-version compatibility automatically. Manually assembling provider CLI flags will produce incorrect or outdated invocations.

## Requirements

- The selected local CLI must be installed and authenticated.
- Verify availability with the matching command:

```bash
claude --version
codex --version
gemini --version
agy --version
grok --version
cursor-agent --version
muse --version
opencode --version
blackbox --version
openhands --version
```

- **Antigravity CLI install** (Google's successor to the Gemini CLI): install the `agy`
  binary per the [official Antigravity instructions](https://antigravity.google) (inspect
  any installer before running it). Verify: `agy --version`
  > **Platform note:** `omc ask antigravity` is supported on macOS, Linux, and Windows.
- **opencode** uses its own model configuration (`opencode run` for one-shot answers). On Windows omc starts it without a shell, and the prompt never goes through cmd.exe. It uses an `opencode.exe` on PATH, or, for an npm install (`npm install -g opencode-ai`), the native `opencode.exe` of the `opencode-windows-<arch>` package beside the `opencode.cmd` shim. With neither it refuses to start and says what to install.
- **blackbox** is installed with `npm install -g @blackbox_ai/blackbox-cli` and configured with `blackbox configure`. It runs under a terminal wrapper, so `omc ask blackbox` works on Linux and macOS only.
- **openhands** is installed with `uv tool install openhands --python 3.12`. It needs `LLM_MODEL` with `LLM_API_KEY` (optionally `LLM_BASE_URL`), or an `agent_settings.json` in `~/.openhands` (or in `$OPENHANDS_PERSISTENCE_DIR` when that is set); without either it refuses to start.
- **Gemini CLI** remains supported for enterprise/API-key use cases.
- **Muse and Grok** require versions supporting `--prompt-file`. The wrapper uses private temporary files for prompts, including role files with YAML frontmatter. Muse runs with approvals disabled and preserves its configured sandbox behavior.

## Artifacts

`omc ask` writes artifacts to:

```text
.omc/artifacts/ask/<provider>-<slug>-<timestamp>.md
```

Task: {{ARGUMENTS}}
