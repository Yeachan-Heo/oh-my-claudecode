---
name: mcp-setup
description: Removed in 5.0.0. Points to Claude Code MCP configuration and forwards the task there; runs no workflow of its own.
disable-model-invocation: true
---

# mcp-setup (removed in 5.0.0)

`mcp-setup` was removed in 5.0.0 and is not an alias. It keeps no state and sets no mode.

Migration: Claude Code MCP configuration, e.g. `claude mcp add <name> ...`

Tell the user that `mcp-setup` was removed and that Claude Code MCP configuration replaces it. Then carry out the task below with that native configuration.

Task: {{ARGUMENTS}}
