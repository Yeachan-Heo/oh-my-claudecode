---
name: migrate-config
description: Import MCP servers, commands, skills and instructions from a Codex or Cursor setup into OMC, with a preview, a conflict check and a rollback id
argument-hint: "--from codex|cursor [--scope project|user]"
disable-model-invocation: true
---

# Migrate Config

Bring an existing Codex or Cursor setup into OMC. The `omc migrate` command does all reading and writing. Do not open the source config files yourself: they can hold tokens, and the command masks env and header values, secret-looking arguments and url credentials in its preview. Apply writes env, header, argument and url values as they are: a project-scope apply puts them into the repository's `.mcp.json`, which is usually committed, and says so in `sideEffects`.

## Steps

1. Preview. Run the command with `--json` and the arguments from the user (`--from` is required; `--scope` defaults to `project`):

   ```bash
   omc migrate --from codex --scope project --json
   ```

   The plan lists each item with an action: `add`, `skip-identical`, `conflict`, `source-missing`, `skip-symlink`, `unsupported`, `already-read` or `add-import`. Show the user the items and the `sideEffects` list. A `sideEffects` line about plaintext values is a warning: say it to the user before the apply, and offer `--scope user` as the alternative that keeps them out of the repository.

2. Conflicts. If any item has action `conflict`, ask the user whether to keep the existing target or overwrite it. Do not overwrite without a yes. A user-scope server that already exists in Claude Code's user `.claude.json` with other content is a conflict too. Conflicts with a reason about an unreadable env table are never overwritten.

3. Apply. Run the same command with `--apply`, adding `--overwrite` only when the user said yes:

   ```bash
   omc migrate --from codex --scope project --apply
   ```

4. Report. Give the user the rollback id printed by the apply step, and the command that undoes it:

   ```bash
   omc migrate --rollback <id>
   ```

   A rollback refuses any item changed since apply and names it. Tell the user to undo their own change, then run the rollback again; do not undo it for them. User scope is all or nothing: if one of its four targets (Claude Code's user `.claude.json`, the Codex `config.toml`, the registry, or the managed-server state) changed since apply, the rollback writes nothing to those four targets and refuses the whole user scope, naming the changed server or target. Files from the same apply (rules, commands, skills) are rolled back separately and are not part of that refusal. The copy from before apply is `user-before.json` in the migration's state directory. A target the rollback would write must also take its bytes back: a second hard link or a read-only file refuses the whole user scope with the reason `hard-links` or `not-writable`, and nothing is written. Tell the user to remove the second link or make the file writable, then run the rollback again. If apply stopped before it read the targets afterwards, the rollback refuses the changed targets under the same whole-scope rule and prints `apply did not finish`: the copy `user-before.json` then holds the targets as they were before apply, and the user restores them from it. Do not restore them yourself: tell the user which targets changed and where the copy is, and run the rollback again only after the user has restored them. Report refused items as they are; do not force them.

## Rules

- Show masked values only. Never print or quote values from `env` or `headers`, and never print a secret-looking argument or a url query.
- Codex hooks are listed as `unsupported` and are not imported.
- Cursor user servers come from `~/.cursor/mcp.json`; project servers come from the project's `.cursor/mcp.json`.
- Do not write to the source files or to the Claude Code user config file by hand. Use the command.
