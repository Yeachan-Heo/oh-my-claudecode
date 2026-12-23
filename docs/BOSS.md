# /boss

`/boss <goal>` (full name `/oh-my-claudecode:boss`) runs autopilot's phases with Claude as the lead and Antigravity CLI (`agy`) helpers writing the code. The workflow is in [`commands/boss.md`](../commands/boss.md).

## You need

- `agy` 1.5.22 or later, signed in with a Google account. `agy usage` does not work with a Gemini API key, so `/boss` would stop at every task.
- A clean, committed project. agy runs with `--dangerously-skip-permissions` in your real folder.

## What each agy task goes through

`scripts/boss-agy.mjs` runs one task and prints one JSON line.

| Check | Stops and asks you when |
|---|---|
| Quota (`agy usage --json`) | any Gemini limit is under 10%, or the quota cannot be read |
| Model (`agy models`) | Gemini Neon (High) for hard tasks, or Gemini Helium (High) for normal ones, is not listed |
| Run | agy is missing, fails, or takes longer than 30 minutes |
| Result | none of the task's files changed, whatever the exit code says. Files git ignores do not count |

The result also lists files that changed outside the task, for Claude to review. When agy ends or is stopped, anything it left running is stopped too.

Claude's own executor agents take over only after you say yes.

Set `OMC_ANTIGRAVITY_TIMEOUT_MS` to change the 30-minute limit. `omc ask antigravity` reads the same variable.

## Other providers

`/boss` uses only Claude and agy. It never starts codex, gemini, grok, cursor or muse, even if they are installed. Their code is still there, and `/ask codex` still works if you type it.

The rest of OMC already defaults to Claude. To keep it that way, put this in `~/.config/claude-omc/config.jsonc` (user) or `.claude/omc.jsonc` (project), and remove any `team.roleRouting` entry that names codex, gemini, grok or cursor:

```jsonc
{
  "team": { "ops": { "defaultAgentType": "claude" } }
}
```

This sets the default only. OMC has no off switch per provider, and `security.disableExternalLLM` blocks agy too, so leave that one unset.
