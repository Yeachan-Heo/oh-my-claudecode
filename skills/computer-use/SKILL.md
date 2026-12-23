---
name: computer-use
description: "Desktop control through the qwen-cua-driver MCP server, opt-in with OMC_COMPUTER=1: read the window state before acting, verify after, and stop at guard denials."
---

# Computer Use

Desktop control is off unless `OMC_COMPUTER=1` is set. With the switch set, `omc gui install` adds the `qwen-cua-driver` server (`qwen-cua-driver mcp`, `CUA_DRIVER_PERMISSION_MODE=standard`) to the OMC MCP registry and syncs the Claude and Codex config. Without the switch, install exits with status 1 and adds nothing.

## Which tools count

OMC applies the computer-use hooks to any MCP tool whose server name contains `cua`, for example `mcp__qwen-cua-driver__type_text` or `mcp__cua__get_window_state`. The driver tools this layer relies on are:

- `get_window_state`: the window's accessibility tree, as text.
- `launch_app`: start an application.
- `type_text`: type text into the focused control.

Check the exact tool names in the MCP tool list before you call them.

## Procedure

1. Read the window state before you act on a window. Act on the `[N]` element rows that this read shows, not on rows from an earlier read.
2. Make one action at a time.
3. Read the window state again and confirm the change in the tree. Do not report success from an action's return value alone.
4. If the tree shows no change, say what you tried and what you saw. Do not write "done".

## What the guard denies (PreToolUse)

- `launch_app` whose `name`, `launch_path` or `bundle_id` names a terminal or a password manager. The lists are `DENIED_APPS` (a substring of the name) and `DENIED_PROGRAMS` (the program name alone, without quotes, directory, `.exe` or arguments) in `scripts/computer-guard.mjs`. Do not launch the same program under another name; tell the user.
- `type_text`, `type_text_chars`, `set_value` and `paste` whose `text` or `value` looks like a credential. The denial reason never repeats the text. Do not retype the secret in pieces; ask the user to enter it.
- A guard error allows the call. The guard fails open, so it is not your only check.

## What observations look like (PostToolUse)

A text block that holds an element tree is cut to 12000 bytes (`TREE_BUDGET_BYTES` in `scripts/computer-observe.mjs`). The header and the `[N]` rows from the top are kept. Rows with the `focused` field are kept even when they fall after the cut, whole. When the focused rows alone exceed the budget, each one is cut on its own and ends with `[focused row trimmed]`. A line `[tree trimmed: N lines omitted]` marks the cut. Screenshot blocks are not changed.

A trimmed tree is incomplete. An element missing from it is not proof that the element is absent.

## Failure notes

- `window_not_found`: the window was not found. Look the window up again before acting.
- `permission_denied`: grant the accessibility or screen-recording permission, or the permission mode the driver needs, then retry.

## Source

The verify-after step and the stop-at-denial rule are adapted from the Hermes Agent computer-use skill (MIT licence). The tool names, switch and guard rules come from this repository's `scripts/computer-guard.mjs`, `scripts/computer-observe.mjs`, `scripts/lib/computer-use.mjs` and `src/cli/commands/gui.ts`.
