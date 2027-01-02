---
name: delegate
description: Permission levels for a delegate agent that acts through its own service account (mail, calendar) reached via an MCP server. Manual only.
argument-hint: "[init --level N --send 'mcp__<server>__send*' | check]"
disable-model-invocation: true
---

# Delegate

A delegate is an agent with its own service account. OMC does not supply the MCP server or the account: you supply both, and you classify the server's tool names in `.omc/delegate.jsonc`. Read `levels.md` (in this directory) before choosing a level.

## Hard blocks

Set `hardBlocks` before any account is connected. They are tool name patterns, like the tool limits below, and a matching tool is refused at every level, whatever the instruction. A sentence matches no tool. Examples: `mcp__<server>__export*` (exporting contacts), `mcp__<server>__*settings*` (the account's identity settings), `Bash` (every Bash call, also of a command taken from an inbound message; block `PowerShell` and `Monitor` too, which also run commands). Use the tool names of your server. Level 3 needs at least one hard block.

## Tool limits

`tools.read`, `tools.draft`, `tools.send` and `tools.admin` hold tool name patterns such as `mcp__gmail__send*`; `*` is the only wildcard, and `init` refuses a pattern without a literal `mcp__<server>__` prefix, and any white space, except in a hard block that is a permission rule (`Bash(git push *)`). Read and draft never send. The guard refuses send on level 1 and gives level 2 send to the native ask rule. Level 3 allows send in the permission rules. Admin is denied at every level. The guard's file rules and refusals are in `guard.md` (in this directory).

1. `omc delegate init --level 1 --read 'mcp__<server>__search*' --send 'mcp__<server>__send*'` writes `.omc/delegate.jsonc` and prints a `permissions` fragment. It refuses when a delegate file already governs the directory.
2. Paste the fragment into your settings yourself. OMC never edits user settings.
3. Set `OMC_DELEGATE=1` to enable the guard and the audit journal. Without it, init and check only generate and report.
4. After any edit to the file, run `omc delegate check`: it prints the current `permissions`. Replace the old rules with them yourself.

## Sandbox

Level 3 needs the sandbox on. `omc delegate check` reports `sandbox` unless `sandbox.enabled` is true in the Claude settings, `guard` unless `OMC_DELEGATE=1`, and `policy` when `.omc/policy.jsonc` has a sandbox finding. Check reads the settings, the standing orders and the policy from the directory that holds the delegate file it finds, not from where it runs. Check only reports these: the guard does not stop a level 3 schedule that lacks them. Run level 3 only in a sandboxed session.

## Audit

`audit: true` is required for level 3. With `OMC_DELEGATE=1`, each send, draft, admin and hard-block call adds one row to `<state>/delegate/audit.jsonl`: time, session, tool, class, level, decision and a hash of the input. Message content is never written.

## Account

The guard enforces the level inside a Claude Code session that loads the OMC plugin. Hosted cloud routines may not load it, so do not rely on the guard there. The scope of the account is set by you at the identity provider; keep it to the minimum (see `levels.md`), because OMC cannot see or narrow it.

Run `omc delegate check` before a level 3 schedule. It lists the conditions that do not hold. The schedule is yours: a system cron that runs `claude -p`.
