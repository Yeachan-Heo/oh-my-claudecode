---
name: guard
description: Session guard. Careful mode asks before destructive Bash or Monitor commands; freeze refuses Write and Edit outside one directory. Manual only.
argument-hint: "[dir|careful|unfreeze|off|status]"
disable-model-invocation: true
---

# Guard

Run the session guard CLI for the current Claude Code session. It sets a state that the PreToolUse hook reads only when `OMC_SESSION_GUARD=1` is set in the environment that starts Claude Code, so the switch must be set before the session starts. The state covers this session only.

## Procedure

1. Resolve the CLI and run it with the user's argument. Quote the directory as one shell word, so a path with a space stays one argument; quote each other word as its own shell word. The resolution works without the plugin variables, so it also finds the CLI of an npm or standalone install:

   ```bash
   cli="${CLAUDE_PLUGIN_ROOT:-${OMC_PLUGIN_ROOT:-}}/scripts/session-guard-cli.mjs"
   if [ ! -f "$cli" ] && omc_bin="$(command -v omc 2>/dev/null)" && omc_bin="$(node -e 'process.stdout.write(require("fs").realpathSync(process.argv[1]))' "$omc_bin" 2>/dev/null)"; then
     # The omc entry is usually a symlink into the package's bin directory; node resolves the link itself (no readlink -f: BSD has none).
     bin_dir="$(dirname "$omc_bin")"
     for d in "$bin_dir" "$bin_dir/.." "$bin_dir/../.." "$bin_dir/../../.."; do
       if [ -f "$d/scripts/session-guard-cli.mjs" ]; then cli="$d/scripts/session-guard-cli.mjs"; break; fi
     done
   fi
   if [ ! -f "$cli" ] && npm_root="$(npm root -g 2>/dev/null)"; then
     cli="$npm_root/oh-my-claude-sisyphus/scripts/session-guard-cli.mjs"
   fi
   node "$cli" <argument words>
   ```

   If no step finds the CLI, node exits with MODULE_NOT_FOUND: that is a failure, handled by step 3.

   Arguments: `<dir>` or `guard <dir>` (careful mode and freeze to that directory), `careful`, `freeze <dir>`, `unfreeze`, `off`, `status`.
2. Exit code 0: report the printed lines, including the resolved directory. If a line starts with `WARNING:`, say that the guard is not active: the hook enforces nothing until `OMC_SESSION_GUARD=1` is set where Claude Code starts and the session is restarted. Do not say the guard is active.
3. Non-zero exit: do not say the guard is active. Show the error and stop.
4. No argument: run `careful` only, then ask the user which directory to freeze. Do not guess one.
5. Run `unfreeze` or `off` only when the user asks for it.

The guard prevents mistakes. It does not stop a model that runs the CLI itself.
