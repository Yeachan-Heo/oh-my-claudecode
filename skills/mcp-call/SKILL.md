---
name: mcp-call
description: Call MCP server tools from the shell with omc mcp, without registering the server in the session. Falls back to mcporter only for OAuth, a daemon or code generation.
argument-hint: <servers | tools <server> | call <server> <tool> [key=value ...]>
level: 2
disable-model-invocation: true
metadata:
  credits:
    mcporter: openclaw
    organisation: OpenClaw Foundation
    url: "https://github.com/openclaw/openclaw/blob/main/skills/mcporter/SKILL.md"
    license: MIT
---

# MCP Call

Call a tool of an MCP server from the shell. The server stays out of the session's tool list.

## First: omc

- List servers: `omc mcp servers --json`
- List tools: `omc mcp tools <server> --json`
- Call a tool: `omc mcp call <server> <tool> key=value --json`
- Arguments as JSON: `omc mcp call <server> <tool> --args '{"limit":5}'`
- Ad hoc server, not saved: `--stdio "<command line>"` or `--url <url>`

Exit codes: 0 success; 1 tool error, server unreachable, or 401 Unauthorized; 2 usage error.

On 401, `omc mcp` does not use the login of Claude Code and keeps no OAuth tokens. Put a token in the server's headers in the Claude config or `.mcp.json`, or make the call from a Claude Code session. An ad hoc `--url` sends no credentials: call the server from a Claude Code session, or add it to the Claude config with a token in its headers.

`tools` and `call` connect to servers, so they need `OMC_MCP_CALL=1` in the environment. Without it they exit 2.

Servers from the project `.mcp.json` run only with `--allow-project-servers`, and only after the user agrees to run them.

## mcporter only when needed

Use mcporter only for what `omc mcp` does not do: OAuth servers, a daemon that keeps a connection, and code generation.

1. Run `command -v mcporter`. If it prints nothing, tell the user to run `npm i -g mcporter`. Do not run it yourself.
2. OAuth: `mcporter auth <server | url> [--reset]`
3. Daemon: `mcporter daemon start|status|stop`
4. Code generation: `mcporter generate-cli --server <name>`, `mcporter emit-ts <server> --mode client|types`
5. Add `--output json` when another program reads the result.

## Boundary

A server that must stay a tool of the session is registered with `claude mcp add` or `omc mcp add`, not called through this skill on every use.
