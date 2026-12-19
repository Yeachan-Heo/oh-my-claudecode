---
name: aside
description: Run the external Aside CLI via `omc aside` for a prompt, account status or the MCP registration line, with no raw CLI assembly; OMC does not install Aside
disable-model-invocation: true
---

# Aside

Use OMC's wrapper around the external Aside CLI. The wrapper finds an existing `aside` binary (`~/.local/bin/aside`, the macOS app path, then `PATH`) and passes the request to it. OMC never downloads or installs Aside.

## Usage

```bash
/oh-my-claudecode:aside <prompt>
```

Examples:

```bash
/oh-my-claudecode:aside "summarize the attached notes"
/oh-my-claudecode:aside exec "check the draft for typos"
/oh-my-claudecode:aside account status
```

## Routing

**Required execution path — always use this command:**

```bash
omc aside {{ARGUMENTS}}
```

Run it with `timeout: 600000` on the Bash call. The wrapper stops an `exec` or prompt after 570 seconds and prints its own message, so a shorter Bash timeout would cut the run off first.

**Do NOT run the `aside` binary directly.** Never run `aside`, `aside exec`, or `claude mcp add` by hand to fulfil this skill. The `omc aside` wrapper resolves the binary path, quotes arguments, and applies the security policy.

## Subcommands

- `omc aside` with no argument: show the resolved CLI path, its version, and this usage.
- `omc aside <prompt>` or `omc aside exec <args>`: run `aside exec`. The words of a bare prompt are joined into one argument.
- `omc aside account [args]`: pass through to `aside account` when the arguments are flags only. Any other words make a prompt, which goes to `aside exec` under the security policy; for an argv that starts with `account`, `mcp`, `repl` or `help`, use `omc aside exec <args>`.
- `omc aside mcp`: print the `claude mcp add --scope project aside -- <path> mcp` line. Run it yourself only when the user asks to register the MCP server.
- `omc aside repl`: needs an interactive terminal on stdin. Refused from an agent Bash call; tell the user to run it in their own terminal.
- `omc aside help`: show usage without starting the binary.

## Security policy

When external LLM providers are disabled (`disableExternalLLM`), `omc aside` refuses `exec`, prompts, `repl`, and `mcp`. `account`, the version check, and `help` still run. A refusal is a policy result: report it, do not work around it.

## Requirements

- The Aside CLI must already be installed. If the wrapper reports that it was not found, show the user the install command it prints and stop; do not run the installer yourself.

Task: {{ARGUMENTS}}
