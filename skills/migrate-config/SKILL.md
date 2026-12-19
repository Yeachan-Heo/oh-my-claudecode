---
name: migrate-config
description: Import MCP servers, commands, skills and instructions from a Codex or Cursor setup into OMC, with a preview, a conflict check and a rollback id
argument-hint: "--from codex|cursor [--scope project|user]"
disable-model-invocation: true
---

# Migrate Config

Bring an existing Codex or Cursor setup into OMC. The `omc migrate` command does all reading and writing. Do not open the source config files yourself: they can hold tokens, and the command masks them.

## Steps

1. Preview. Run the command with `--json` and the arguments from the user (`--from` is required; `--scope` defaults to `project`):

   ```bash
   omc migrate --from codex --scope project --json
   ```

   The plan lists each item with an action: `add`, `skip-identical`, `conflict`, `source-missing`, `skip-symlink`, `unsupported`, `already-read` or `add-import`. Show the user the items and the `sideEffects` list.

2. Conflicts. If any item has action `conflict`, ask the user whether to keep the existing target or overwrite it. Do not overwrite without a yes. Conflicts with a reason about an unreadable env table are never overwritten.

3. Apply. Run the same command with `--apply`, adding `--overwrite` only when the user said yes:

   ```bash
   omc migrate --from codex --scope project --apply
   ```

4. Report. Give the user the rollback id printed by the apply step, and the command that undoes it:

   ```bash
   omc migrate --rollback <id>
   ```

   A rollback refuses any item changed since apply and names it. Report refused items as they are; do not force them.

## Rules

- Show masked values only. Never print or quote values from `env` or `headers`.
- Codex hooks are listed as `unsupported` and are not imported.
- Do not write to the source files or to `~/.claude.json` by hand. Use the command.
