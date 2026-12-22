# Hooks System

> OMC's hooks intercept Claude Code lifecycle events to enable magic keywords, context injection, and quality enforcement.

## What Are Hooks?

Hooks are scripts that execute automatically in response to Claude Code lifecycle events. oh-my-claudecode extends Claude Code's default behavior with its own hooks.

When a user submits a prompt, a tool runs, or a session starts/ends, hooks fire automatically to inject additional context, activate modes, and manage state.

## How Hooks Work

Hooks are defined in a `hooks.json` file. Each hook follows this structure:

```json
{
  "EventName": [
    {
      "matcher": "*",
      "hooks": [
        {
          "type": "command",
          "command": "node",
          "args": [
            "${CLAUDE_PLUGIN_ROOT}/scripts/run.cjs",
            "${CLAUDE_PLUGIN_ROOT}/scripts/hook-script.mjs"
          ],
          "timeout": 5
        }
      ]
    }
  ]
}
```

- **EventName**: The lifecycle event the hook responds to
- **matcher**: Condition for running the hook (`*` matches all cases)
- **command**: The program to spawn. Published plugin hooks use `node`
- **args**: Arguments passed to that program. The first is `run.cjs`; the second is the hook script
- **timeout**: Maximum execution time in seconds

Published plugin hooks use exec form: `command` is `node` and `args` names `scripts/run.cjs` plus the hook script. Claude Code and Grok substitute `${CLAUDE_PLUGIN_ROOT}` inside each arg and spawn `node` with no shell, so a plugin root that contains spaces stays one argument. A host that ignores `args` and runs `command` as a shell string would start bare `node`, and the hook would miss its script. `find-node.sh` remains for the HUD and for repairing older Unix caches whose non-interactive PATH does not include `node`.

Hook output is injected into Claude via `<system-reminder>` tags. Additional context is passed through `hookSpecificOutput.additionalContext`.

**Hook timing (opt-in).** With `OMC_HOOK_TIMING=1` (only the value `1`; anything else leaves it off) `scripts/run.cjs` appends one row `{ts, hook, ms}` to `hook-timing.jsonl` in the Jev log directory (`OMC_JEV_LOG_DIR`, default `~/.omc/state/jev`; `run.cjs` does not resolve a project state root, so without the variable the file is in your home directory, not under the project's state root; set `OMC_JEV_LOG_DIR` when you switch timing on to keep it next to the other Jev logs of the project; the diagnostic tool reads both places when it is not given a directory) whenever it starts a hook. `ms` is the time from the start of the whole `run.cjs` process to its exit, node start included, so it is the cost the host pays for the hook, not the hook logic alone. `hook` is the script file name plus its arguments (for example `subagent-tracker.mjs start`; the runner does not know the hook event), with control characters replaced by spaces and cut to 200 characters. The row is written synchronously when the process exits, so a hook that fails, times out or ends through `process.exit` still has a row; a run that never starts a hook (no target, an unknown target, `git-guardrails.mjs` while it is switched off) has none. The file follows `OMC_JEV_LOG_MAX_MB` like the other Jev logs (same value rules; unset means no rotation): before the next append a file above the limit is renamed to `hook-timing-YYYYMMDD-HHmmss-<pid>.jsonl` (UTC time and the process ID, see [Log rotation](JEV.md#log-rotation)). Unlike the other Jev logs, which keep every rotated file, this file keeps only the newest two rotated files and deletes older ones, because it gains a row per hook run. A failed write, rotation or delete is ignored: nothing is printed and neither the exit code nor the output of the hook changes. A run leaves no row when it ends without an `exit` event: a process killed with SIGKILL, and a SIGTERM, SIGINT or SIGHUP that reaches a hook run through the worker path (for example `keyword-detector` and `skill-injector` on `UserPromptSubmit`, `git-guardrails` on `PreToolUse`) or the `SessionEnd` path; the generic path handles those three signals and still writes its row. Without the variable the runner does one environment check and nothing else. `tools/diagnostics/hook_latency_p95.mjs` reads these rows (see `tools/diagnostics/README.md`).

## Hook Categories

OMC hooks fall into four categories:

### Core Hooks

Handle orchestration, keyword detection, and mode persistence.

| Hook | Description |
|------|-------------|
| keyword-detector | Detects magic keywords and activates corresponding skills |
| persistent-mode | Enforces continuation when an execution mode (ralph, autopilot, team, etc.) is active — injects reinforcement messages on Stop to prevent premature halting |

### Context Management Hooks

Manage memory, project state, and compaction.

| Hook | Description |
|------|-------------|
| notepad | Compaction-resistant memory system |
| project-memory | Manages project-level memory |
| pre-compact | Processes state before compaction |

### Quality / Verification Hooks

Handle code quality, permissions, and subagent tracking.

| Hook | Description |
|------|-------------|
| permission-handler | Handles permission requests and validation |
| subagent-tracker | Tracks subagent spawn and completion |
| code-simplifier | Auto-simplifies recently modified files on Stop (opt-in) |
| workflow-drift-guard | Blocks only closed, local Stop-hook selection forks with two known-live alternatives and unchanged fake-completion blockers |

## Hook integrity (opt-in)

With `OMC_HOOK_INTEGRITY` set to `warn` or `enforce` (any other value leaves the check off, and it is off by default), OMC keeps a SHA-256 baseline of the hook scripts of the plugin. The baseline is written at the first SessionStart of each plugin version, in the state directory of the plugin root (`~/.omc` for an installed plugin, so every project shares it), read-only (0444). Before a hook runs, `scripts/run.cjs` compares its script with the baseline:

- `warn`: a tampered script runs, and stderr names it.
- `enforce`: a tampered `PreToolUse` hook is refused with a permission decision (`deny`); any other tampered hook is skipped with a system message. The hook does not run in either case.

While the check is on, in warn and in enforce alike, a write tool call or a Bash command that writes into the baseline directory, or into one of its parents (for example `rm -rf` of the state directory), is refused. The parent rule also refuses a plain copy into a parent directory (`cp file <parent>`), because the guard does not tell a destructive write from a copy. A Bash command that runs `omc hook-integrity store` is refused too. A Bash command the scanner cannot read to its end is refused too when it names `hook-integrity` or `.omc`. A write the scanner does not read (a shell variable that holds the path, a glob, a script run by an interpreter) is not caught.

`omc hook-integrity verify [--json] [--root <dir>]` prints `PASS`, `FAIL`, `WARN` or `SKIP` for each script and exits 1 only when one is tampered. A script listed in hooks.json that is missing prints `SKIP` and a baseline entry with no listed script prints `WARN orphaned`; both exit 0. `omc hook-integrity store` replaces the baseline; use it after a deliberate change of a script within the same version. On a directory without `hooks.json` it keeps the file list of the baseline it replaces, and it refuses (exit 1) when there is none.

Limits: the check protects a script changed after the first start of a version. It does not stop a malicious package, nor a process that also rewrites the baseline outside a session. The baseline holds the entry scripts only: those listed in hooks.json, the modules it lists and `scripts/run.cjs`. The local modules these scripts import (`scripts/lib/*.mjs`) are not hashed, so a change to one of them is not reported while the entry script itself is unchanged. At run time `scripts/run.cjs` cannot check itself; only `verify` reports a changed `run.cjs`. A standalone install (`~/.claude/hooks`) has no `hooks.json`. With the switch on, the installer stores a baseline of the files it copies there (the hook scripts, `lib/*.mjs`, `find-node.sh`, `lib/config-dir.sh` and `lib/state-lock.mjs`), and `omc hook-integrity verify --root ~/.claude/hooks` checks them against that baseline. A failed store (for example an unwritable state directory) leaves the hooks installed and prints a line saying the baseline was not stored. Those hooks do not go through `scripts/run.cjs`, so a tampered standalone hook is reported but not blocked. The baseline is stored for the state root of the hooks directory itself, so `verify --root` finds it from any working directory. The write guard covers the baseline of the plugin root's state directory only; the standalone baseline is covered only when both state directories are the same.

## Disabling Hooks

### Disable All Hooks

```bash
export DISABLE_OMC=1
```

With the plugin installed, `DISABLE_OMC=1` (or `true`) stops every plugin hook in `hooks/hooks.json` before it starts; a disabled hook prints nothing and exits 0. Two hooks still run: `git-guardrails` (use `OMC_GIT_GUARDRAILS=0`), and the subagent and failure hooks that release agent pool reservations when `OMC_JEV_POOL=1`.

### Disable Specific Hooks

```bash
export OMC_SKIP_HOOKS="keyword-detector,notepad"
```

Separate hook names with commas to skip only those hooks.

## Record commands (opt-in, OMC_OFF_RECORD=1)

With `OMC_OFF_RECORD=1` (default off), a prompt whose first line is one of these commands is handled by the hooks:

- `omc: off-record` / `omc: on-record`: an off-record session sends nothing out (notifications, Jev) and writes no `<remember>` entry or wiki capture. The state is kept per session.
- `omc: no-recall <prompt>`: this prompt gets no learned skills, and the hook adds a note saying so. Project memory, the wiki index, auto-memory and CLAUDE.md still load for it. The rest of the prompt is handled as usual.
- `omc: help`: blocks the prompt with the list of these forms and the session's state. The host keeps the prompt in its transcript.

## Five-hour limit guard (opt-in, not part of the plugin hook set)

`tools/five-hour-guard/` holds a guard process and a `PreToolUse` hook for people who run many sessions on one Claude subscription. It works only with a Claude subscription (OAuth login) and only while something keeps OMC's usage cache fresh: the OMC status line with rate limits shown (`elements.rateLimits` is not `false`) or a running `omc wait`; without that the guard holds nothing and says so in its log. The guard reads the five-hour usage that OMC already caches (`.usage-cache-anthropic.json` under `plugins/oh-my-claudecode/` in the Claude Code configuration directory). At a threshold (97 % by default) it writes a pause file, and the hook makes every tool call of every session that loads it wait until the window resets plus a margin. Nothing is denied and no signal is sent, so sessions stay alive and keep their id. A dead guard releases the sessions after a heartbeat deadline, and a missing, unreadable or expired pause file means "not paused" (fail-open).

Nothing is registered by default: `hooks/hooks.json` and the hook set of the plugin do not change, and the hook runs only after you add its entry to your own `settings.json` with `five-hour-guard-settings.py add`. The optional `OMC_FIVE_HOUR_GUARD_CONFIG` variable names the JSON configuration file of the guard and of the settings tool (the hook reads no configuration file). The guard acts before the limit, while `omc wait` acts after it. See [tools/five-hour-guard/README.md](../tools/five-hour-guard/README.md) for the input, the configuration, the sessions that are never held, the emergency release and the limits.

---

## Lifecycle Events

Claude Code emits events throughout a session. OMC attaches hooks to these events to extend behavior. There are 12 lifecycle events.

### UserPromptSubmit

Fires when the user submits a prompt.

| Script | Role | Timeout |
|--------|------|---------|
| `keyword-detector.mjs` | Detects magic keywords and invokes the corresponding skill | 30s outer host fuse; 8s trusted Worker limit |
| `skill-injector.mjs` | Injects skill prompts and, when its switches are set, the top-of-mind block (see below) | 30s outer host fuse; 12s trusted Worker limit |

Runs on all user input (`matcher: "*"`). When the keyword detector finds keywords like "ralph" or "autopilot", it injects the corresponding skill invocation instruction via `additionalContext`. Parallel work is invoked explicitly with `/oh-my-claudecode:team` and is not auto-detected.

The top-of-mind block is added by `skill-injector.mjs`, first in its output. It adds nothing unless one of its sources is set. `OMC_TOP_OF_MIND_TEXT` and `OMC_TOP_OF_MIND_FILE` (a leading `~/` is expanded) give the text; the text comes first, then the file. `OMC_TOP_OF_MIND_DIRECTIVES=1` adds the `priority: "high"` user directives of the project memory. `OMC_TOP_OF_MIND_MAX_CHARS` (default 4000, at most 9500, smaller values than 54 fall back to the default) limits the whole block, frame included. The host caps each `additionalContext` field at 10 000 characters, and the learned skills of the same prompt share that field, so the block gets at most 9500 minus their length (they are at most 3000 characters). A longer block is cut at a character boundary and ends with `[top-of-mind truncated]`.

Cost: the host keeps each injected block in the conversation, so every turn adds one copy. The size of the cost is the block size times the number of turns until the next compaction; with the default 4000 characters, 100 turns add about 400 000 characters of context. The hook also runs on turns that come from `/loop`, background subagents and messages of another session. It adds no process and no hook entry: the block is built inside `skill-injector.mjs` (`hook-process-budget.test.ts` keeps two node processes per prompt). `DISABLE_OMC=1` turns it off, and so does `OMC_SKIP_HOOKS=skill-injector`; `OMC_SKIP_HOOKS=top-of-mind` turns off the block only.

`skill-injector.mjs` matches skills stored in the project (`.omc/skills` and `.agents/skills`) by default. Set `OMC_TRUST_PROJECT_SKILLS=0` (or `false`, `off`, `no`; any case, spaces ignored) to match only the user-level skills; a project skill is then not injected, and it still appears in the skill list of the MCP tools. Any other value, or unset, keeps project skills on.

The 30s timeout is a per-command outer host fuse that includes launcher startup before `run.cjs`. Once the runner reaches its exact trusted Worker branch, `keyword-detector.mjs` is limited to 8s and `skill-injector.mjs` to 12s; lower manifest limits are never extended. A command that never reaches `run.cjs` can consume its full 30s outer fuse. The host schedules the two commands externally, so this does not claim an aggregate prompt latency.

Plan attestation notice (`OMC_PLAN_ATTEST_GUARD=1`, off by default): `keyword-detector.mjs` runs its check only when the variable is exactly `1`. With the switch off it loads nothing extra, starts no process and writes nothing. With the switch on, it compares every plan in the project's attestation registry (written by `omc plan attest <file>`) with the current file text and adds a `[PLAN CHANGED]` note to `additionalContext`, once per changed version per session. The note is recorded in `state/sessions/<session>/plan-attest-notified.json`; the hook never writes the registry.

### SessionStart

Fires when a new session begins.

| Script | Matcher | Role | Timeout |
|--------|---------|------|---------|
| `session-start.mjs` | `*` | Session initialization, state restoration, project memory rescan and summary, wiki index, run advisories | 5s |
| `setup-init.mjs` | `init` | Initial setup wizard | 30s |
| `setup-maintenance.mjs` | `maintenance` | Maintenance tasks | 60s |

The `init` and `maintenance` matchers only run in special cases. For normal session starts, only `session-start.mjs` (matcher `*`) executes.

### PreToolUse

Fires immediately before Claude uses a tool.

| Script | Role | Timeout |
|--------|------|---------|
| `pre-tool-enforcer.mjs` | Validates rules before tool use | 60s |

Runs on all tool calls (`matcher: "*"`). Enforces agent permission restrictions (e.g., blocking Write/Edit for read-only agents).
Denies Task/Agent calls whose `subagent_type` names a bundled skill (issue #3667): instead of Claude Code's generic native "Agent type not found", the hook returns a precise error naming the Skill tool and the correct identifier, and forbids closest-match agent substitution.
The exact canonical shipped script runs in the trusted Worker path; untrusted paths, event mismatches, and extra arguments retain the isolated child-process fallback.
With `OMC_SHELL_CHECKS=1` it also checks Bash and PowerShell commands, and `Write`, `Edit`, `MultiEdit` and `NotebookEdit` calls aimed at a path under `/dev`, before they run (see [Shell Checks](#shell-checks-scriptslibshell-checksmjs)).
With `OMC_ROOT_SEARCH_GUARD=1` it refuses `Grep`, `Glob` and `Bash` searches that read the filesystem root, the home directory or a directory above it (`scripts/lib/root-search.mjs`; the rule for broad directories is in `scripts/lib/broad-directory.mjs`). A refused Bash command can run once with the prefix `OMC_ALLOW_ROOT_SEARCH=1`. Limits: a search that `find -exec`, `xargs` or `env -S` runs, a script run by file name, and a search after a `cd` to a directory the guard cannot name are not read.

The agent-spawn preflight context gate (`evaluateAgentHeavyPreflight` in `scripts/lib/pre-tool-enforcer-preflight.mjs`) was removed. `Agent` calls were never blocked by it, and a `Task` call is no longer blocked from the transcript context percentage. `OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD` is retired and has no effect; a SessionStart with it set prints a notice. To guard context near the end of a session, set `OMC_CONTEXT_GUARD_THRESHOLD` for `context-guard-stop.mjs` (see [Stop](#stop)).

### Denial counter

The variables for this section are in the [Jev environment variables](JEV.md#environment-variables) table of `docs/JEV.md`.

Opt-in with `OMC_JEV_DENIAL_COUNTER=1`. Every refusal of `pre-tool-enforcer.mjs` (agent pool, agent type, plan write guard, shell checks, session handoff, `/goal` guard, skill-vs-agent, model routing, force delegation, read budget, unchanged-file read (`read-dedup`)) passes through one counter. A model that repeats the same refused call gets an escalation instead of a bare refusal. The module is `scripts/lib/jev-denial-counter.mjs`. With the switch unset the refusal text is unchanged and no counter file is written.

- **Key.** The guard name and the normalized reason. UUIDs, timestamps, times of day, epoch milliseconds, temp paths and long hex values are replaced by placeholders, so one loop shares one key.
- **Window.** `OMC_JEV_DENIAL_WINDOW_S` seconds (default 120). The windowed count of a key resets only after the window.
- **Degrees.** At `OMC_JEV_DENIAL_K` repeats (default 3) the refusal gets a reminder to change approach. At `k + 2` (default 5) it gets a block: change the plan of action, or end the turn with a line `BLOCKED: <reason, at least 20 characters>`.
- **One attempt per model response.** Calls of one response count once. The package key is the id of the last assistant message of the transcript. Without a transcript id, same-key denials less than 2 s apart count once.
- **Session ceiling.** `OMC_JEV_DENIAL_SESSION_MAX` (default 20) counts the denials of one guard in a session. It never resets within the session, and at the ceiling the text says so.
- **Marker.** Every counted refusal ends with `[denial <hash> #<n>]`, where `<hash>` is the 16-hex SHA-256 prefix of the normalized key, the same value as the `key` field of the journal. `#0` means the number is unknown.
- **Sentences.** Every counted refusal (with `OMC_JEV_DENIAL_COUNTER=1`) also gets two fixed sentences: the action was not performed, and do not repeat the same call. The `read-dedup` refusal gets only the first, because its way out is the identical repeat. Refusals of the agent pool, of the agent type guard and of the `/goal` guard (`ultragoal-goal` and `ultragoal-goal-missing`) get a third sentence, the way out: arm a monitor or wait for the notification when the refused tool is `BashOutput` or `TaskOutput`, otherwise use the existing result and change the plan.
- **Texts.** `OMC_JEV_DENIAL_TEXTS=1` gives the `/goal` refusal the `BLOCKED:` ending instead of the activate-`/goal` sentence, and the agent-type refusal (`OMC_AGENT_TYPE_DENY`) the same `BLOCKED:` ending after the choose-another-type sentence, with or without the counter. It does not change the common sentences.
- **Release.** `OMC_JEV_DENIAL_RELEASE=1` lets the `/goal` refusal (`ultragoal-goal`) pass after the session ceiling, in a main Claude session only. The missing-goal variant (`ultragoal-goal-missing`), subagents and every other guard are never released.
- **Provider process.** With `OMC_PROVIDER` set (see [Provider workers](PROVIDER-WORKERS.md)) nothing is released, not even the `/goal` refusal. At the session ceiling the text is `[DENIAL COUNTER: BLOCKED]` with the `BLOCKED:` line to end the turn with, instead of the session ceiling text, and the journal row of the action has `action: "blocked"` and `result: "blocked"`.
- **State.** `<state root>/state/sessions/<session>/denials-<agent_id or main>.json` (characters of the agent id outside `A-Za-z0-9_-` become `_`), written atomically under a lock. The hook resolves the path with the same session path helper the other hooks use (`resolveSessionStatePathsForHook`) before any guard runs; a session id that helper does not accept (empty, or with a path separator or dots) is not counted: the refusal stays, with the marker `#0`, and one `state` row with action `state-path-unavailable` goes to the journal. The counts are keyed by hashes of the denial keys; the once-per-key action markers carry the normalized key itself, which includes the denial text (up to 2000 characters) once a reminder or block has fired. At most 64 entries per map. An unreadable state (truncated JSON or wrong shape) counts as a crossed threshold for that one call; the state then restarts at one denial.
- **Journal.** `denials.jsonl` in `OMC_JEV_LOG_DIR`, or `<state root>/state/jev` when that is unset. Rows carry `ts`, `ts_ms`, `point: "denial"`, `id`, `kind` (`denial`, `release`, `state`, `outcome`, `handoff`, `end`), `session_id`, `agent_id`, `guard`, `key`, `n`, `sessionCount`, `k`, `maxSession`, `degree` (0, 1, 2), `result` (`denied`, `passed`, `blocked`), `action` (`escalation-1`, `escalation-2`, `deny-storm`, `blocked`, `release`, `state-broken`, `state-nan`, `state-lock-unavailable`, `state-path-unavailable`), `reason_code` (`guard_denial`; the rows of the [ultragoal Stop](#ultragoal-stop-progress-release-scriptslibjev-progressmjs) use `timeout` and `stop_release`, and its `end` rows carry no `n`, `k` or `maxSession`), `effectiveness` (`null`, reserved for later outcome rows), `state` (`ok`, `broken`, `nan`, `lock-unavailable`, `path-unavailable`), `tool_name` and `tool_use_id`. A row fires once per action. Every decision row is followed by an `outcome` row whose `ref` is the decision `id`. A row is at most 2000 characters (longer string fields are cut and the row gets `truncated: true`), and the file rotates at 1.5 MB.
- **Lock.** `OMC_JEV_DENIAL_LOCK_MS` (default 1800) and `OMC_JEV_DENIAL_LOCK_ATTEMPTS` (default 50). When the lock is unavailable the increment is not counted, a `state-lock-unavailable` row is written, and the refusal gets the marker (`#0`) and the common sentences but no escalation text.

### Session handoff

The variables for this section are in the [Jev environment variables](JEV.md#environment-variables) table of `docs/JEV.md`.

Opt-in with `OMC_JEV_HANDOFF=1` (off by default; without it the transcript size is not read, no state is written and the `/goal` refusal is unchanged). For a long main session whose transcript is growing toward the size `pre-tool-enforcer.mjs` can still read (25 MiB), `scripts/lib/jev-handoff.mjs` gives a controlled way to hand the work to a fresh session:

- **Warning.** From `OMC_JEV_HANDOFF_WARN_MIB` (default 20) the hook attaches a warning with the handoff steps to the calls that pass. The first warning comes when the threshold is crossed, the next ones after the transcript grows by `OMC_JEV_HANDOFF_STEP_MIB` (default 1). A warning counts as given (its row and its place in the state) only when it is attached to a call that passes: a call that a later guard refuses keeps it for the next one. The size is read with a `stat`; the file is not read.
- **Handoff mode.** With an active ultragoal and a transcript over 25 MiB (the `/goal` guard cannot read the transcript any more) the refusal of the `/goal` guard is replaced. Only the handoff tools pass: Write and Edit of the handoff file (`OMC_JEV_HANDOFF_FILE`, default `HANDOFF.md`) in the working directory of the session or in its state directory, for a file that does not exist or was written by this session; Read, Grep, Glob; ToolSearch, ListAgents, SendMessage; and one Bash command of the session launcher (`OMC_JEV_HANDOFF_COMMAND`, default `jev-session`, a wrapper on `PATH` that runs `scripts/jev-session.mjs`), with `--brief` equal to the registered handoff file, until a start is confirmed. The hook sees the command before it runs, so the confirmation comes from the launcher's own journal (`sessions.jsonl` in the Jev log directory, with its rotated archives) (an archive is read when the end of the second in its name is not before the call, because the name holds whole seconds): a row for this brief since the call whose starter exited 0 closes the launcher for good (`successor_started` in the state); a row that is not a start (a refusal by the session pool, a failed start) lets the call be repeated; with no row yet the call counts as running for 150 s and a repeat is refused with a message that says so; after 3 calls that started nothing the launcher is refused. Every other tool is refused with the handoff steps and a first line `use <model> <effort>` for the successor, taken from the row of the launcher in `sessions.jsonl` (the model of the last assistant message of the transcript when there is no row; no line otherwise).
- **Takeover.** The successor appends a line `<marker> <successor name> <ISO time>` to the handoff file (`OMC_JEV_HANDOFF_MARKER`, default `TAKEN OVER:`). From then on every tool of the handing-over session is refused. The line counts only when the file changed after the last write of the handing-over session itself, so a line the session appended itself does not close it. The hook sees a write before it runs and never its result, so it keeps two hashes for the session's last write: the content it predicted and the content the file had when the write was registered (what the file stays when the write fails); a file in either state is the session's own, and only a content that is neither, with a takeover line in it, closes the session.
- **Subagents** (hook input with `agent_id`) pass at a transcript over the limit.
- **Counter and journal.** Handoff refusals go through the [denial counter](#denial-counter) under the guard name `handoff`, which is never released. Every event writes one row with `kind: "handoff"` to `denials.jsonl` (`action`: `warning`, `handoff-allowed`, `handoff-refused`, `handoff-subagent`, `handed-over-refused`). The state of a session is `<state root>/state/sessions/<session>/handoff.json`, with the path resolved by the same session path helper as the denial counter state (a session id it does not accept has no handoff state: the `/goal` refusal stays as it is). It holds `handoff_path`, `handoff_hash` and `handoff_before_hash` (the registered write, see Takeover), `last_warning_bytes`, `launcher_attempts` and `launcher_attempt_ts` (the launcher calls let through; whether one started a session is read from the launcher's journal) and `successor_started`. The admission of a launcher call (the read of the state, the check of the gate and the record of the attempt) runs under a lock file beside the state file (`handoff.json.lock`), so parallel launcher calls of one session are let through one at a time; when the lock is not obtained within 0.7 s the launcher call is refused as still in flight, and any other call is judged without it. A launcher call counts as in flight until the full time its launcher can run without writing its journal row has passed: the session counter (10 s), the query of Jev (`OMC_JEV_TIMEOUT_MS`, 10 s more for the resolver to start and finish), the start and the repeat of it without the flags of Jev's choice (120 s each), and a margin of 10 s; only after that (and without a start row) may it be repeated.

### On-request handoff (`scripts/lib/handoff-inject.mjs`)

Opt-in with `OMC_HANDOFF=1` (off by default). The `handoff` skill writes `HANDOFF.md` in the working directory. This is separate from the size-triggered `OMC_JEV_HANDOFF` above, and both share the file name.

- **Marker.** A successful Write or Edit of the handoff file (`post-tool-verifier.mjs`) writes `<state root>/state/handoff-pending.json`: the file path, the `sha256` of its content, the time, the source session, the host process pid (`OMC_SESSION_OWNER_PID`, or the parent process when it is unset) and the boot id.
- **Injection.** A SessionStart with `source: "clear"` in the same host process injects the file once, when the marker is under 60 minutes old and the file still has the recorded hash. The block is `<handoff-context path="...">`: the full text up to 2500 characters (a longer file keeps its headings and its beginning), or the path with a request to read the file when the full text does not fit the start budget (`OMC_SESSION_START_CONTEXT_BUDGET`). A block is shown in the start context before advisory messages.
- **Claim.** Once the block is in the final context, the hook appends a takeover line (`TAKEN OVER: <session id> <ISO time>`, using `OMC_JEV_HANDOFF_MARKER`) to the file and sets `claimed_by` in the marker. A second clear injects nothing.
- **Refusals.** A clear from another host process, a `startup` or `resume` source, or a file that changed after the marker was written does nothing to the marker and the file. A changed file adds one `systemMessage` line.

### Plan reminder (`scripts/lib/plan-reminder.mjs`)

Opt-in with `OMC_PLAN_REMINDER=1` (off by default). A plan that `ExitPlanMode` names, or a Write or Edit of a file in a plan directory (`<state root>/plans`, the `plansDirectory` setting, `~/.claude/plans`), is recorded as one line in `<state root>/state/plan-pointer.jsonl`, so a plan in the shared Claude plans directory belongs to the project that wrote it. The file is cut to its last 200 lines once it passes 64 KiB.

- **Startup.** The latest plan of the project is offered once per session (marker `state/sessions/<session>/plan-reminded`), after the handoff block and before the advisories. The sources, in order: the active `boulder.json` plan, the plan of the last pointer, the newest file in `.omc/plans`, the newest file in a configured plans directory inside the project. The shared directory is read only through a pointer. The block is up to 1800 characters with the plan content (a longer plan keeps its headings and its beginning), or the pointer alone when that does not fit. A plan older than 14 days gives the pointer only. A plan the same session wrote is not offered.
- **Clear.** Only the pointer (path, title, modification time, up to 300 characters, no content), and only for a plan changed within `OMC_PLAN_REMINDER_CLEAR_HOURS` (default 12).
- **Refusals.** `compact` and `resume` sources give nothing; the marker is written only once the final context carries the block. The 300 ms source deadline and the start budget apply.

### Project registers start line (`scripts/lib/project-registers.mjs`)

Opt-in with `OMC_PROJECT_REGISTERS=1` (off by default). The SessionStart context gets a `<project-registers>` block with up to two lines: `Designs on branch <branch>: N revisions, latest <file>` (the revisions under `<state root>/designs/` whose file name is a revision name and whose frontmatter names the current branch; with `OMC_CONTEXT_TEXT_SANITIZE` on, the branch is cleaned as host text and the file name is written as an identifier) and `Open issues: N (k critical, m high)` (from `<state root>/ISSUES.md`). A line is left out when its register has no entry. The two lines stay within 440 bytes; when they do not, the designs line is dropped. The block is fitted after the advisories and before the workspace layout block, through the shared start budget (`OMC_SESSION_START_CONTEXT_BUDGET`), so it never pushes out the restore or an advisory that fits. The `design-lineage` and `issues` skills write the registers. The block is listed in the text-cleaning section below. The registers belong to the state root, not to one repository: every repository that shares a state root (the repositories of a workspace, or a submodule that uses its superproject's `.omc/`) shares its designs and `ISSUES.md`, and a design matches the branch by name only.

### Repo map at session start (`scripts/lib/repo-map-start.mjs`)

Opt-in with `OMC_REPO_MAP_START=1` (off by default; without it the start context is unchanged). The block is `<repo-map>`: the ranked definitions of the working directory, the same map the `repo_map` tool prints, cut to `OMC_REPO_MAP_START_TOKENS` tokens (default `1024`, at most `4096`; other values fall back to the default). Focus is the files changed in the recent git commits.

- **Source.** The block is read from the cache that `repo_map` writes (`<state root>/state/repo-map/<hash>.json`). No source file is parsed at start. A cached file whose path, mtime or size no longer matches the disk is left out.
- **Refresh.** A start with the switch on runs one detached child, the refresh bundle `bridge/repo-map-refresh.cjs` (built by `npm run build` from `src/tools/repo-map-refresh.ts`, with `zod` inlined), which calls `repo_map` over the directory, so the next session has the current map. The child stops itself after 2 minutes, and a folder has one refresh at a time (a lock beside the cache file, released when the child ends or after 10 minutes). `@ast-grep/napi` stays external and is resolved the way the bundle's banner resolves it: from the plugin root's `node_modules`, then on `NODE_PATH`, then in the global npm root. Where it resolves nowhere no child starts, the block keeps the cache it has, and the user is told once per plugin location, in the system message, that the refresh is off, with the command that installs the plugin's dependencies.
- **Cold start.** With no cache the session gets no map block; the first session after the switch is turned on has none.
- **Budget.** With the switch on the default context budget (`OMC_SESSION_START_CONTEXT_BUDGET`, 6000 characters) grows by the map budget plus 32 characters for the tags. An explicit `OMC_SESSION_START_CONTEXT_BUDGET` is used as it is. The block is kept only whole, after the advisories and before the workspace tree (`OMC_WORKSPACE_TREE`), and it sorts after the project memory and the notepad.

### PermissionRequest

Fires when a permission request arises during Bash tool execution.

| Script | Matcher | Role | Timeout |
|--------|---------|------|---------|
| `permission-handler.mjs` | `Bash` | Handles Bash command permissions | 5s |
| `session-events.mjs deck` | `*` | Records the pending permission for the Stream Deck control while `deck.enabled` is true | 5s |

`permission-handler.mjs` only processes permission requests for the Bash tool. `session-events.mjs deck` records the request of every tool and does nothing while `deck.enabled` is off (default). See [docs/STREAMDECK.md](STREAMDECK.md).

### Notification

Fires when Claude Code sends a notification.

| Script | Matcher | Role | Timeout |
|--------|---------|------|---------|
| `session-events.mjs deck` | `idle_prompt` | Records the idle prompt for the Stream Deck control while `deck.enabled` is true | 5s |

The host sends an idle notification with a delay, so the idle entry can appear after the prompt it describes.

### PostToolUse

Fires after a tool use completes.

| Script | Role | Timeout |
|--------|------|---------|
| `post-tool-verifier.mjs` | Verifies tool results and injects additional context | 10s |
| `project-memory-posttool.mjs` | Updates project memory, for Read, Write, Edit, Glob, Grep, and Bash results | 3s |
| `post-tool-rules-injector.mjs` | Injects matching project rules and the README.md and AGENTS.md files from the file's directory up to the working directory, for Read, Write, Edit, and MultiEdit (both parts together within 9000 characters; a rule or context file that does not fit is named in a notice, not injected, and is injected by a later call that has room). For Write, Edit, and MultiEdit it also runs the opt-in formatter (`OMC_FORMATTER=1`, off by default) and adds a note when the formatter changed the file. The hook runs under the 3s timeout that every hook has, for every user. With the switch on, the formatter's probes and runs share a 2s budget inside that timeout (see the Formatter section) | 3s |

Injects additional guidance based on Read, Write, Edit, and Bash results. For example, after reading a file it may hint "consider using parallel reads."
These exact canonical shipped scripts use the trusted Worker path without changing their manifest timeout budgets. The verifier retains statistics for the current session and the 99 most recently updated historical sessions so per-tool writes stay bounded. With `OMC_SHELL_CHECKS=1`, `post-tool-verifier.mjs` also records known shell error classes of Bash and PowerShell results (see [Shell Checks](#shell-checks-scriptslibshell-checksmjs)). Disable all four with `DISABLE_OMC=1` (or `DISABLE_OMC=true`) or `OMC_SKIP_HOOKS=post-tool-use`; `project-memory-posttool` also accepts its script-specific token.

#### Task List (`scripts/lib/jev-task-list.mjs`)

Opt-in storage of the task list each agent keeps with the task-list tool (`task_list`, served by the standalone MCP server and by the in-process server of `createOmcSession()`, and listed in the exported `allCustomTools` that `omc capabilities` reads) and with the built-in task tools (`TaskCreate`, `TaskUpdate`, `TodoWrite`, `update_plan`, `wrap_up`). Set `OMC_TASK_LIST=1` to enable it. Without it the tool is not registered and the hook writes nothing. With it, the `PostToolUse` hook `post-tool-verifier.mjs` (registered for every tool in `hooks/hooks.json`) saves every list call, so no hook has to be registered. The list of an agent is what the agent itself sent to these tools, except that a `task_list` call that leaves no task in progress saves its first pending task without an id as in progress; nothing judges the work. The main thread keeps `main.json`, a subagent keeps `<agent_id>.json`, both under `<log dir>/lists/<session_id>/`.

Every call is first written as one event file, then folded into the list under a lock. An event keeps only the fields the list reads, with every text cut to 2000 characters, masked and then cut to 600 characters (the `task_list` tool refuses a text of more than 2000 characters, and a list sent as JSON text of more than about 200000, before it walks them) (an array sent as JSON text, such as `items`, `todos` or `done`, is parsed first and kept as an array, so a long one still changes the list as the call asked), so an event stays far below the 1 MiB the reader accepts; a `done` list of more than 50 numbers, a number above 50 (a list holds at most 50 tasks), a `start` above 50, a number sent as text of more than 16 characters (checked before the text is trimmed), and a text naming a task (`done`, `drop`, `start`) that is blank, over 2000 characters or digits only are refused by the tool and by the hook alike, so an accepted call is a saved call; an event that would still exceed it is not written, and a row with `event: "event_too_large"` goes to `<log dir>/task-list.jsonl`. A `TodoWrite` call of more than 50 tasks leaves the newest 50 and the count of the dropped ones in the list file. Event files that a fold published but did not remove (an interrupted fold) are removed at the next fold. The files of a call (the event, the claim of a task number, the token of a lock) are written in full: the bytes a write stored are counted and the rest is written, a write that stores nothing fails the step (a row with `event: "event_write_failed"` for an event), and the temporary file of a failed event write is removed. The list is what the events give when they are replayed in the order of their calls (the time in the event name, then the monotonic clock tick of the call that follows it in the name, which orders two calls of one millisecond), not what each call does to the list when its hook happens to publish. A hook can be held up between its call time and the moment its event is visible, and then publish after a fold has seen a later call. So an event stays in its folder until it is more than 10 s older than both the clock and the newest call seen, and the list file keeps `base`, the list as it was before those events (with `base_name`, the name of the last call settled into it, and `last_event_ms`, the time of the newest call seen): every fold replays the events that stayed on `base`, and a call that becomes visible late takes its place before the later ones, whatever the order in which the hooks published. An older `TaskUpdate` to `in_progress` does not land over a later one to `completed`; a deletion that becomes visible after a `done` or `start` by number is replayed before it, so the call reaches the task that is at that number then; a `TaskCreate` that becomes visible after an `advance` is replayed before it, and the `advance` starts the task; a `done` that found no list does not complete a task created after it, and completes one created before it; a list replaced by a later call stays as that call sent it. A call that edits tasks and changes nothing when it is folded is no special case: it stays among the events like the others and takes effect when an older call it depends on becomes visible, and not for a task created after it. The events older than the window are settled: they go into `base` for good, their names into `folded` (the newest 500; a settled call that changes nothing is removed without a write of the list file, unless a tree of its session is still hidden and the folder holds no more than 500 files, see below) and their files are removed, as are the leftovers of a fold that was interrupted between its write and its removals. A call whose name is not above the last one settled, or whose time is more than 10 s older than the newest call the file holds, comes from a clock set back, not from a hook held up: the events are settled and the call is applied last, as a call of the moment. A clock set forward and then back keeps that rule on until the real time passes the newest call time the file recorded: until then a hook held up between its call and its publication is not put in the order of the calls. `updates` counts the calls that changed the list; `rev` counts the writes of the list file and is what a fold compares before it publishes, because a call that becomes visible late can change the list and leave `updates` as it was. The `task_list` tool and the hook hold every item to the declared schema (`content` a non-empty string, `status` one of the three, `note` absent or a string): the tool refuses a call that breaks it, and the hook saves nothing for such a call. A lock that is not taken within 1.5 s leaves the event for the next fold and writes a row with `event: "lock_timeout"` to `<log dir>/task-list.jsonl`. A lock a dead holder left is moved aside only when it is older than 60 s and the file judged old (age, token and identity are read from one open handle) is still the one at the lock path right before the move; the moved file is checked again and a lock that turns out to be another holder's is put back. A holder whose lock was taken over leaves the lock path alone when it ends. Mutual exclusion is best effort for the instant between the move and the put back; what a fold relies on is its own check: it publishes the list and removes its events only while the lock file still holds its token and no other fold has published the list since it read it (the write count `rev` of the list file is the same), otherwise the events stay for the next fold. The lock file lies in the session directory, so the check also tells that the path still names the directory the fold started in: the list is written to a temporary file first, the check is made after that, and the rename follows, so a fold held up after its check, whose directory the retention sweep moved away and another hook made again, finds no temporary file at the new path and publishes nothing instead of putting its older list over the newer one; the check also stands before the removal of each event. What stays open is the instant between the check and the rename, or the unlink, of the same fold. A session directory under `lists/` that nothing in it, including its event folders, touched for 7 days is removed at most once an hour by a list call: the directory is moved to a hidden name, judged again there and moved back when it was written to meanwhile; when another hook has made the directory again in between, the moved tree is merged into the new one instead (the events and task claims it holds arrive, nothing the new directory already has is replaced, lock files and temporary files stay behind). A list file the new directory has stays; when that list has settled no call yet, the base of the moved list (with its settled names and its clock, not its events) becomes the base of the new one and the events of both trees are replayed on it, so what the moved list had settled is not lost, and the list is folded again when the merge is done (also when the list of the moved tree is restored because the new directory has none, and when only events arrive, so the list file shows what the events give). A tree that goes back to its own name by the one rename is folded the same way, since the directory may have been moved after an event was published and before its fold wrote the list. The merge of the events of a moved tree runs under the lock of the live list and judges them against the record it read under that lock, so it checks before each event that the lock is still its own; when another sweep moved the live directory away and a hook made it again, the lock is gone, the merge stops, the events not yet moved stay in the hidden tree and the next sweep merges it against the record that is there then. The same check precedes the move of a list snapshot of the hidden tree, which is linked into the live directory or parked as `<key>.json.moved` only under a lock that is still the merge's own. A list that has an events folder is taken together with its events, in one step under the lock of the live list, so no fold publishes between the adoption of the base and the judging of the events; when that lock is not taken within 1.5 s the list and its events both stay in the moved tree for the next sweep. When the new list has settled calls of its own and none of them replaced the list (the record says so; calls by task id that net to nothing, such as a task made and deleted, count as by id), the new list is put over the list of the moved tree as it is shown, with the events of its window applied: the tasks only the moved list holds stay, the new tasks are put over them by id, and the marks and the clock of the new list stay; a call that the moved tree held as an event is then already part of the list, and is dropped as behind. A settled call on a task only the moved list holds, made in the new directory, changed nothing there and is not part of the result: such a call is kept while a tree of the session is hidden only as long as the fold that settles it writes nothing else, and a fold that also changes the list settles and removes it with the rest. Keeping settled calls longer would need retention without a bound, so this stays a limit of the design. When the new list has settled calls that replaced the list (a task without an id, or none), when its lock is not taken within 1.5 s (a list without an events folder), or when one of the two lists is unreadable, the list file of the moved tree is kept next to it as `<key>.json.moved`, which nothing reads, with a row `event: "moved_list_set_aside"` in `<log dir>/task-list.jsonl`, and only the events of the moved tree reach the live list (a call that the moved list had settled is then not part of it). Of the events of the moved tree, whatever became of its list, one that the live list has settled past (its name is not above the last call settled there, or its time is more than 10 s older than the newest call the live list holds) does not reach it either: the calls after it are settled and their events removed, so its place in the order of the calls cannot be restored, and applying it last, as a call of the moment, would put an older call over newer ones. It is dropped with the moved tree, which still counts as merged, and a row with `event: "moved_events_behind_settled"` (the list file, the session and the number of dropped calls) is written; the decision is made under the lock of the live list, so a tree whose lock is not taken in time stays hidden for the next sweep, which runs an hour later at the earliest: when the live list went on meanwhile, the events of that tree are behind it by then and are dropped. A tree that could not be merged completely is merged or removed by a later sweep, as it is in use or idle. While a tree of a session is under its hidden name, a settled call of that session that changes nothing (a `TaskUpdate` of a task the list does not hold) is not removed: no mark of the list says it was seen, the hidden tree may hold the task it is about, and the tree is merged against marks that know nothing of it, so the call has to be there to take its place after the task; the first fold after the tree is merged or removed settles it. The calls are kept only while the folder holds no more than 500 files: a tree that can be neither merged nor removed must not make the folder, which every fold reads, grow without end, and past that the calls are removed as they are when no tree is hidden. Once a later call changes the list, the calls settled up to then, such a call among them, are in its marks, and the events of the hidden tree behind them are dropped as described above. A hook that made its directory just before the move gets ENOENT at its next file operation (the claim of a task number or the temporary file of its event) and repeats that step from its mkdir, at most three tries, so its call is saved in a new directory; a call that only changes part of the list (`TaskUpdate`, `done`) finds no list in a session removed this way and changes nothing, which is the retention and not the race. The hook fails open: a failure changes nothing and the hook prints the quiet output. `task-list.jsonl` and `batches.jsonl` are rotated at 50 MB: a larger file is renamed to `<name>-<YYYYMMDD-HHmmss>-<pid>.jsonl` (UTC) in the same directory before the next row is appended, and rotated files are never deleted.

After a `compact` or `resume` SessionStart, the open tasks of the agent go back into the context as one `Open tasks:` line: at most 10 tasks of 120 characters each, the rest counted as `+N more`; completed tasks are left out. A subagent transcript names the list of that agent, otherwise the main list is used. A `compact` start whose context already has an `Open tasks:` line from the work-state registry gets no second one. With `OMC_JEV` naming `compaction`, every list call also adds its open tasks to the registry. When that line is added, the `[PENDING TASKS DETECTED]` message for `todos.json` is left out of the same start.

With `OMC_TASK_LIST=1`, the status prefix of PreToolUse messages (`[N active, M pending] `) counts the list of the calling agent when that list exists. The PreCompact checkpoint `todo_summary` counts the native tasks of the session (completed; pending or in progress while incomplete) and, with `OMC_TASK_LIST=1`, the list items without a task id; when both are empty it reads `todos.json` as before.

`jev-task-list-state.mjs` is a second entry point of the same storage, kept for tests and for anyone who registered it by hand before. It is not registered in `hooks/hooks.json`: a registration would start one node process for every list call of every user, also while `OMC_TASK_LIST` is unset. If you register it, keep `run.cjs` and the 3 s timeout: the 1.5 s lock wait is sized for the runner's budget of a 3 s hook. When both entry points see one call, the list keeps the call once: the fold skips the second event that carries the same `tool_use_id`.

`scripts/jev-task-list-batch.mjs` writes one row per batch of tool calls to `<log dir>/batches.jsonl`. It is not registered either, because the `PostToolBatch` event is not used by any hook in this repository and its support by the host is unverified. Register it only after checking that the host sends that event.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_TASK_LIST` | (unset) | `1` enables the task-list tool, the list saving of the `PostToolUse` verifier and the open-tasks line at `compact` and `resume` SessionStart. Any other value leaves them off. |
| `OMC_TASK_LIST_STOP` | (unset) | `1`, with `OMC_TASK_LIST=1`, blocks a Stop while the main list has open tasks, with the open tasks numbered for `task_list done:[n]` and `drop:[n]`. A subagent's Stop with open tasks on its own list is blocked once (`SubagentStop`); its reason asks for the final report again, and the next Stop of that agent is released. At most three blocks per version of the main list (`Reminder n/3`); a Stop that re-enters the hook and one that ends with a question to the user are not blocked by it, and an active mode (ralph, autopilot, team) decides the Stop before it is checked. Any other value leaves it off. |
| `OMC_TASK_LIST_EAGER` | (unset) | `1`, with `OMC_TASK_LIST=1`, adds a short notice to the first prompt of a session that names no mode, asking the agent to send its plan to `task_list` before the first edit. `native` needs no `OMC_TASK_LIST`: the notice names the host's task tool (`TaskCreate`, or `TodoWrite` with `CLAUDE_CODE_ENABLE_TASKS=0`) and is given only when `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` or the session model, recorded by SessionStart in `state/sessions/<session>/session-model.json`, has the task tools by default (Opus 4.7, Sonnet 4.6, Haiku 4.5 and older). The notice is printed once per session: a question, a prompt with a mode keyword, plan mode, a session that already has a list and a disabled task-list group (`OMC_DISABLE_TOOLS=task-list`) do not use it up. Any other value leaves it off. |
| `OMC_TASK_LIST_LOG_DIR` | `<state root>/state/task-list` | Log directory override for the lists and the two log files. Unset, the hooks put it under the state root of the project of the call (the root the other session state uses, so `OMC_STATE_DIR`, worktrees and a workspace marker apply); `<home>/.omc` only where that root is the home directory. |

Setting `OMC_SKIP_HOOKS=task-list` (or `DISABLE_OMC=1`) turns the list saving off. In the two MCP servers the tool can be hidden with `OMC_DISABLE_TOOLS=task-list`; the exported `allCustomTools` aggregate is not filtered by that variable.

With `OMC_TASK_LIST=1` the answer of the task list tool is the list as it stands after the call (`hookSpecificOutput.updatedToolOutput`): the open tasks by their number, in progress ones first, and the count of done tasks, at most 1200 characters; tasks beyond ten are counted as `+N more`. A call the list does not take (a number of `done` or `start` beyond the list, or a change before any list is sent) is not applied as a whole: the answer starts with `Not applied: <reason>`. The host's own list tools (`TaskCreate`, `TaskUpdate`, `TodoWrite`, `update_plan`) keep their output.

With `OMC_TASK_LIST=1` the user can edit the main list of a session from the shell: `omc tasks done|drop|start|rm <n|text>` and `omc tasks append <text>`, and move the list to and from a file: `omc tasks export [file]` writes `TODO.md` in the project directory (a `## phase` heading before each run of tasks of one phase, then `- [ ]` pending, `- [x]` completed, `- [~]` in progress and `- [-]` dropped lines), and `omc tasks import [file]` replaces the list with the tasks of the file (at most 50 tasks of 2000 characters). The session is `--session <id>`, else `CLAUDE_CODE_SESSION_ID`, which the host sets in Bash commands; without either the command exits 1 and says so. `--agent` is refused. A refused edit prints `Not applied: <reason>` and exits 1, and an accepted one prints the list. The next prompt of the main thread then carries the edited list once, as `The user edited the task list (omc tasks). Current list:` followed by the list, at most 1300 bytes, with or without a mode keyword; a later edit prints it again. Agents cannot send `append`: the list tool refuses it, and the saved list ignores it.

#### Task list journal (`OMC_TASK_JOURNAL=1`)

With `OMC_TASK_LIST=1` and `OMC_TASK_JOURNAL=1` each published fold of a list is one numbered record in the `journal/` folder of the task-list log directory (`OMC_TASK_LIST_LOG_DIR`, default `<state root>/state/task-list`). A record holds the list after the fold and the operation (`op`) of the last call the fold took in; a fold can take several pending calls of one list at once. `op` is one of `replace`, `start`, `done`, `drop`, `advance`, `create`, `update` and `complete`. A failed append (the lock not taken, or a write that fails) leaves no record and no number: a change that failed to append is not in the journal, and readers see no gap for it, so a lost append is not visible to them.

Retention keeps a record while one of two floors protects it: the newest `OMC_TASK_JOURNAL_RETAIN_ROWS` records (default 100000) and the records younger than `OMC_TASK_JOURNAL_RETAIN_DAYS` days (default 7). A floor of 0 is off, and with both at 0 nothing is removed. Pruning runs every 1000 records and on `omc tasks events prune`. The retention values, like the switches, are read from the process environment or, when unset there, from the `env` block of settings.json.

`omc tasks events tail [--since N] [--limit N] [--follow] [--exit-on-stdin-eof]` prints the records after a checkpoint, `export [file]` writes all of them, and `serve [--port N]` serves them on 127.0.0.1 (port 0 picks a free one). A checkpoint below the oldest retained record is refused with `events_journal_truncated` on stderr and exit code 2, which names the window; a pruned journal is never handed over as if it were whole. With the switch off the `events` subcommands exit 1 with `events_journal_disabled`.


#### Model Overlay (`scripts/model-overlay.mjs`)

Set `OMC_MODEL_OVERLAY=1` to enable the model-specific behavior overlay (default: off). The overlay text comes from `templates/model-overlays/` (index in `index.json`): a `<model-overlay name="...">` block is added at SessionStart for the session model, on `startup`, `compact` and `clear`, and skipped on `resume` when the session already carries the same overlay. Subagents get the overlay for their role; the model is taken from the recent `Agent` call, or from the agent's frontmatter alias when no fresh call is recorded.

A file with the same name in `~/.omc/model-overlays/` replaces the shipped text.

The `PostModelSwitch` hook is not in `hooks/hooks.json`. It needs host version 2.1.251 or later. To use it, add this to the user-level `settings.json` (replace `<plugin-root>` with the absolute path of the installed plugin):

```json
{
  "hooks": {
    "PostModelSwitch": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"<plugin-root>/scripts/run.cjs\" \"<plugin-root>/scripts/model-overlay.mjs\"",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

Without this registration the overlay still applies from SessionStart, and a model change takes effect at the next SessionStart.

### Formatter (`scripts/post-tool-formatter.mjs`, `scripts/lib/formatter.mjs`)

Opt-in with `OMC_FORMATTER=1` (off by default). After a Write, Edit or MultiEdit the first matching formatter that succeeds (or rewrites the file) runs on that file, and the context gets a note only when it changed the file; the note names that formatter. The built-in entries are in `scripts/lib/formatters.json`. The entries that rewrite a file with their default style run only where the project configures them: ruff and uv need a ruff configuration, rubocop a `.rubocop.yml`, standardrb a `.standard.yml` or a `standard` line in the `Gemfile`, and ktlint and shfmt an `.editorconfig`. The user's `formatter` key in `~/.claude/.omc-config.json` sets the command, the extensions, the environment or `disabled` for an entry. A project turns entries off in `<state root>/config.json`: `false` switches every formatter off, and `{ "<built-in>": { "disabled": true } }` switches one off. A project file cannot add a command. One call has a 2 s budget for its probes and runs, so the formatter ends inside the 3 s timeout of the hook that runs it; a formatter that is slower is cut at the budget, and the error is logged. Failures go to `<state root>/formatter.log`.

Trust: the built-in mix, rubocop, standardrb and prettier entries run the project's own configuration code on each edit (for example a `.formatter.exs` with `require:`, or a `.rubocop.yml` that loads plugins). A cloned repository's config files therefore run code when the switch is on. Turn the switch off, or disable the entry, to stop that.

Windows: the package formatters (prettier, oxfmt, biome) are not run, because their bin is a shell shim that the hook cannot start. The other built-in entries run as on other systems when their executable is on `PATH`.

The PostToolUse rules handler runs the formatter in-process under its 3 s timeout, the same for every user (see the PostToolUse table above). With the switch off no formatter process starts.

### Read dedup (`scripts/lib/read-dedup.mjs`, `OMC_READ_DEDUP=1`)

Opt-in with `OMC_READ_DEDUP=1` (off by default). PostToolUse records each Read of an agent: one record per file, keyed by realpath, with the file's mtime, size and inode, in `<omc root>/state/sessions/<session>/read-dedup-<agent>.json` (at most 500 records per file), resolved through the canonical session path helper. PreToolUse refuses a Read of a file whose content the agent still holds, which is a file unchanged since its record. The refusal says the way out: the identical call, repeated right after the refusal, goes through and drops the record, so a model that really lost the content gets it back.

- A full read holds the whole file: every targeted read (offset or limit) of it is refused once, and only the identical repeat goes through.
- A write or an edit forgets its file. SessionStart sources compact, clear, resume and fork forget every file of the session.
- Never refused: an empty file, PDF, notebook, image, automatic memory under `~/.claude/projects/<project>/memory/`, and a path matching `context.readDedup.allowPaths` (read-budget glob patterns in the OMC config, for example `.omc/config.json`).
- A state file that no session has written for 30 days is removed when a new session records a read.
- The refusal gets no do-not-repeat sentence from the denial counter, because the identical repeat is its way out.

### MCP server health (`scripts/lib/mcp-health.mjs`)

Set `OMC_MCP_HEALTH=1` to add a notice of the MCP servers that are not connected (default: off; without the variable nothing is read, no `claude` call is made, and no notice is added). SessionStart reads the record that `claude mcp list` left for the project and adds a `<system-reminder>` block naming the servers that are not connected, with the time of the check. The rules below say which servers are named. A record older than 24 hours is not shown. The notice never shows commands, URLs or environment values.

A server listed in `mcp.required` of `.omc-config.json` is named, marked `(required)`, whenever it is not connected, and the notice says not to assume their tools are available; a required server that the list does not name is shown as `not listed`. Other failed servers are named only when tool search is off (`ENABLE_TOOL_SEARCH=false` or `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`), because the host then does not report them to the model.

A record older than an hour, a missing record, and a record that shows a notice each start a refresh in a detached child (`claude mcp list`, 20 s limit), but at most one refresh starts per project per hour: a failed refresh stores nothing, and the start itself is recorded, so the sessions within that hour start none. A refreshed record shows from the next session on. Output that has text but no row the parser reads (for example a changed row shape or status words) stores nothing, so no notice is built from it. `omc doctor mcp` runs the same check on demand and exits 1 when a required server is not connected or the list cannot be read.

### Tool pruning (`scripts/lib/toolprune.mjs`)

Off unless `OMC_TOOLPRUNE` is `propose` or `apply`. With the switch on, the `PostToolUse` verifier records the project root with each session's tool counts in the session statistics file; with it off, no project path is written. The project root is taken from `CLAUDE_PROJECT_DIR`, else from the working directory of the Claude Code process (`CLAUDE_PID`, Linux only; the Bash tool has no `CLAUDE_PROJECT_DIR`), else from the directory of the call, so a `cd` does not move it. Of that directory it is the workspace root (the directory with `.omc-workspace`), else the git top level, else the directory itself. SessionStart, the verifier and `omc toolprune` all resolve it the same way, so a session run from a subdirectory of a repository counts for that repository. A candidate is `NotebookEdit` or an MCP tool of the OMC server (full name with the plugin prefix `mcp__plugin_oh-my-claudecode_t__`; a call under `mcp__t__` counts as the same tool) that no skill, agent, command and no `AGENTS.md` names. The tools that are never pruned are `Read`, `Edit`, `Write`, `Bash`, `Grep`, `Glob`, `Agent`, `Task`, `AskUserQuestion`, `TodoWrite`, the task-list tools, `WebSearch` and `WebFetch` (named by the external-context skill), the MCP tools that the skills, the agents, the commands or `AGENTS.md` name (LSP including `lsp_goto_definition`, AST-grep, `python_repl` which the scientist agent runs Python through, trace, wiki), and the state, notepad, project-memory and skill-loader tools that modes call.

A candidate is proposed when none of the last `OMC_TOOLPRUNE_SESSIONS` sessions of the project, each with at least `OMC_TOOLPRUNE_MIN_CALLS` calls, used it. Fewer qualifying sessions propose nothing.

- `omc toolprune status` shows the mode and whether the project is quiet (read only).
- `omc toolprune propose` lists the proposal (needs `propose` or `apply`).
- `omc toolprune apply` writes the proposal as `permissions.deny` into `.claude/settings.local.json` of the project (needs `apply`). It is refused while a session of the project was active within `OMC_TOOLPRUNE_QUIET_MINUTES`, and it refuses a settings file that is not valid JSON, leaving the file unchanged.
- `omc toolprune restore` removes only the deny rules that `apply` added, recorded in `.omc/state/toolprune.json`. It is not sticky: with `OMC_TOOLPRUNE=apply` still set, the next quiet `SessionStart` writes the same rules again. Unset `OMC_TOOLPRUNE` to keep them off.
- At `SessionStart`, mode `apply` writes the proposal once the project has been quiet for the window, and adds one line that names the number of tools and the restore command. Mode `propose` and unset write nothing.

| Variable | Default | Meaning |
|----------|---------|---------|
| `OMC_TOOLPRUNE` | (unset, off) | `propose` lists the unused tools; `apply` also writes them at `SessionStart`. Any other value is off. |
| `OMC_TOOLPRUNE_SESSIONS` | `5` | Sessions of the project looked back over (positive integer; other values use the default). |
| `OMC_TOOLPRUNE_MIN_CALLS` | `20` | Calls a session needs to count (positive integer; other values use the default). |
| `OMC_TOOLPRUNE_QUIET_MINUTES` | `60` | Minutes with no active session of the project before `SessionStart` writes (positive integer; other values use the default). |

The thresholds come from the TokenEconomizer README (MIT). The probe of the token saving (`scripts/probe-toolprune.mjs`) needs a logged-in Claude Code session and is run by the owner before `apply` is recommended.

### Temp file tracking (`OMC_TEMP_CLEANUP`)

Off unless `OMC_TEMP_CLEANUP` is `track` or `clean`. The `PostToolUse` verifier records a file when a `Write` call created it (the response is of type `create`; an overwrite is not tracked) or when a `Bash` `mktemp` call printed its path, and the file lies under `os.tmpdir()` and is named like a test (`test_*`, `*.test.*`) or a temp file (`tmp_*`, `*.tmp`, `scratch_*`). A default `mktemp` name (`tmp.XXXXXXXXXX`) matches none of these names, so it is not tracked; a template with a `tmp_` prefix (`mktemp /tmp/tmp_name.XXXX`) is. Never tracked: a file in the project (the hook's `cwd`, or a directory with a `.git` entry on the way up to the temp directory), under a `claude-*` directory (the session scratchpad is one), or a symlink. The tracking state is `<project>/.omc/state/sessions/<session>/temp-tracked.json`; decisions are appended to `temp-cleanup.log` in the same directory.

- `track` only records.
- `clean` also deletes at `SessionEnd`: the tracked test files of the ending session, the test files of sessions that ended with files left, and the tracked temp files older than seven days (at most 200 per run).
- `omc tmp status`, `omc tmp dry-run` and `omc tmp clean` show or delete the tracked files on demand; `omc tmp forget <path>` stops tracking a file and keeps it.

With the switch unset, nothing is tracked and the session-end outcome has no `tempCleanup` entry.

### InstructionsLoaded

Fires when Claude Code loads a rule or instruction file natively. The load reason is `path_glob_match`, `nested_traversal`, `session_start` or `compact`. `scripts/instructions-loaded-journal.mjs` (matcher `*`, asynchronous, 3s) appends one line per load to a journal of the session, `<OMC state>/rules-injector/<session_id>.instructions-loaded.jsonl`, with the realpath of the file, the load reason and a timestamp. The journal writes no context.

The rules injector (`post-tool-rules-injector.mjs`) and the directory context injector skip the files that the journal lists, so the same file is not put into the context twice: the rule file or the `AGENTS.md` that Claude Code has loaded is left out, and the other sources are injected as before. `session-start.mjs` clears the journal of a session that resumes after a compaction (`source: compact`), since the files it lists are no longer in the context. The skipping is on by default and is turned off by `OMC_RULES_NATIVE_DEDUPE=0`, which restores the injection of every source. A journal event that arrives after the injector has already injected a file cannot remove that copy; the copy then appears twice in the context.

### PostToolUseFailure

Fires when a tool use fails.

| Script | Role | Timeout |
|--------|------|---------|
| `post-tool-use-failure.mjs` | Provides recovery guidance for failed tool use | 3s |

With `OMC_SHELL_CHECKS=1`, the script also records known shell error classes of failed Bash and PowerShell calls (see [Shell Checks](#shell-checks-scriptslibshell-checksmjs)).

With `OMC_JEV_POOL=1`, the script also releases the agent-pool reservation of a failed Agent/Task call by its `tool_use_id`. It runs before the early returns of the script and also when the script is skipped; with the variable unset the pool module is not loaded.

Disable via `DISABLE_OMC=1` (or `DISABLE_OMC=true`) or `OMC_SKIP_HOOKS=post-tool-use-failure` (the `post-tool-use` token also skips it, alongside `post-tool-verifier.mjs`).

### SubagentStart

Fires when a subagent is spawned.

| Script | Role | Timeout |
|--------|------|---------|
| `subagent-tracker.mjs start` | Tracks subagent start, injects prompts | 3s |

Records the subagent name, start time, and session information. With `OMC_JEV_POOL=1`, it also commits an agent-pool reservation of the session to alive (also when the tracker is skipped): the oldest pending one whose `subagent_type` is the `agent_type` that started (the namespace before `:` and the letter case do not count) and whose label (the `name`, else the `description`, of the Agent call) is the one the start carries, else the oldest of that type, else the oldest pending one, with the `agent_id` recorded on it (calls of one type and label are interchangeable and commit in the order of their reservations); with the variable unset the pool module is not loaded.

`subagent-tracker.mjs start` in a provider session (`OMC_PROVIDER_STATE_DIR` set) also writes the role of the subagent to `accounts/agents/<session_id>/<agent_id>.json` in that state directory: the part of `agent_type` after the last colon, so `my-plugin:reviewer` gives `reviewer`. The account pool reads the file for requests whose `x-claude-code-agent-id` header carries that `agent_id`. That the hook's `agent_id` equals that header is an assumption, not verified on a real host; `scripts/provider/probe-agent-id.cjs` checks it (see `docs/PROVIDER-WORKERS.md`). A request with no matching file takes the session's account. Outside a provider session nothing is written.

### SubagentStop

Fires when a subagent completes.

| Script | Role | Timeout |
|--------|------|---------|
| `subagent-tracker.mjs stop` | Tracks subagent completion; with `OMC_TASK_LIST_STOP=1` may block once for open tasks on the agent's own list | 5s |

With `OMC_JEV_POOL=1`, `subagent-tracker.mjs stop` also releases the agent-pool reservation of the stopped agent: the alive one that carries its `agent_id`, else the oldest alive one of the session that has no `agent_id` recorded, else the oldest alive one, else the oldest pending one; also when the tracker is skipped. A stop that the completion gate blocks keeps the reservation.

With `OMC_SUBAGENT_STOP_GATE=1`, the tracker holds back the stop of a tracked subagent, with a reason it can act on, in these cases. The hook returns `{"continue":true,"decision":"block","reason":...}` and the agent is not marked completed. Each agent is held back at most 3 times; the fourth stop completes it. Abnormal terminations and stops without a tracked agent entry pass.

- **Any agent type:** with `OMC_BG_JOBS_GATE=1`, a background job the agent started that the host still lists as running; with `OMC_AGENT_YIELD=1`, a declared structured result that the agent has not submitted with `agent_yield`.
- **OMC roles only** (`oh-my-claudecode:<role>`, or an unprefixed name of a shipped agent file): the final report is empty, shorter than 40 characters, or, for the eight roles with a final-response contract, lacks the section that contract requires. A report starting with `SUCCESS` or `FAILED:` passes the section check. Host agent types (`Explore`, `general-purpose`, custom types) are not held for their report.

Only the subagent hold (a running background job, an unsubmitted declared result) needs `OMC_SUBAGENT_STOP_GATE=1`. `OMC_AGENT_YIELD=1` alone turns on the omc-steps, the declaration, the recording and the `structured` field. `OMC_BG_JOBS_GATE=1` alone turns on the main Stop hook and the team loop. The declared structured result is set by an `omc-yield`, `omc-steps` or `omc-workpool` block in the Agent prompt (see `OMC_AGENT_YIELD`), so a host agent type holds it when its Agent call declared one.

`OMC_BG_JOBS_GATE=1` (default off) is the background-job gate: a background Bash or Agent call of a subagent is recorded by the PreToolUse hook (`state/sessions/<session>/owned-jobs/<agent_id>.json`), and only such a job that the host's list of running jobs (`background_tasks` of the stop payload) still shows as running holds the stop. The same switch makes the team loop name the teammates waiting on the leader.

`OMC_AGENT_YIELD=1` (default off) turns on the structured result: the `agent_yield` tool is registered, an `omc-yield` block in an Agent prompt declares an output schema, `omc-steps` declares 2 to 8 ordered steps, and `omc-workpool` declares a list of items. A declaration is given to the next subagent of its type that starts (a start carries no tool-use id), so parallel Agent calls of one type can swap their declarations, and a declaration of a denied Agent call stays pending for 2 minutes. The schema is checked against a subset of JSON Schema: `type`, `enum`, `const`, `properties`, `required`, `additionalProperties` (`true` or `false`), `items`, `minLength`, `maxLength`, `minItems`, `maxItems`, `minimum` and `maximum`, plus annotations (`$schema`, `$id`, `title`, `description`, `$comment`, `default`, `examples`). A declaration with any other keyword, such as `format` or `$ref`, is refused when the Agent call is made.

With `OMC_AGENT_RESULT=1`, a stop that is not blocked saves the full final report of the agent to `state/sessions/<session>/agent-results/<agent_id>.json` (mode 0600). The text is the handback report when the agent recorded one, else `last_assistant_message`; it is masked for secrets in chunks under 1.5 seconds and cut at 200000 characters, and `truncated` is set when a part was not kept. The path is named in the hook's `systemMessage`, and the file is written after the answer is printed. The `agent_result` tool reads it. At `SessionEnd`, results older than `OMC_AGENT_RESULT_RETENTION_DAYS` (default 14; 0 keeps them all) are removed.

A stop of a `code-reviewer`, `architect` or `critic` agent that is not held back also writes a review record to `ultragoal/review-records.jsonl` under the OMC state root. The record names the HEAD and a digest of the working tree (uncommitted changes and untracked files, `.omc/` excluded) at the agent's start and at its stop, and the verdict the reply ends with: `APPROVE`, `REQUEST CHANGES` or `COMMENT` under `### Recommendation` for code-reviewer; `architectStatus: CLEAR | WATCH | BLOCK` for architect; `VERDICT: APPROVE | ITERATE | REJECT` for critic. A reply without that section gets a null verdict, which counts as no record. The record is invalid when the tree changed between the start and the stop. The verdict is read from the reply text (`last_assistant_message`). The tree read has a budget of 1.2 seconds; past it the digest is null. `OMC_ULTRAGOAL_STRICT_GATE=1` (or `omc ultragoal checkpoint --strict`) makes the final checkpoint refuse unless a valid code-reviewer `APPROVE` record and a valid architect `CLEAR` record name the committed tree it judges. Under that switch the `Write`, `Edit`, `MultiEdit` and `NotebookEdit` tools cannot write the records file. Records are written with the switch off too; only the refusal and the write guard are opt-in.

When the stop carries `agent_transcript_path`, the hook sums the token usage of the subagent's transcript into `token_usage` (input, output, cache read, cache creation), keeping the last row of a repeated `message.id`. The read is bounded: 800 ms and 20 MB at most, and the stages before the state lock end within 3.5 s of the start of the hook (2.5 s on Windows). A cut-off read or a transcript without usage records is marked `partial`; the transcript is written asynchronously, so the total can miss the last response. `OMC_SUBAGENT_TOKEN_LIMIT` (default unset, check off) sets a limit on that total: above it the agent is marked `token_limit_exceeded`, the hook returns a `systemMessage`, and `trace_summary` lists the agent. The token total is also written to the replay as `tokens`.

With `OMC_VERDICT_GATE=1`, `subagent-tracker.mjs stop` also checks the final report of an agent whose type is listed in `OMC_VERDICT_GATE_AGENTS` (comma separated; the namespace prefix and letter case do not count; unset or empty lists nothing). When the last assistant message has no unambiguous `VERDICT` field, the hook returns `decision: "block"` once, with a request for the field. A field is `VERDICT:` at the start of a line, or `**VERDICT:**`, or a `## VERDICT` heading with the text on the next line; it must carry exactly one verdict word (`APPROVE`, `REJECT`, `ITERATE`, `PASS`, `FAIL`, `INCOMPLETE`, `REQUEST_CHANGES` or `REQUEST CHANGES`, `NEEDS_MORE_EVIDENCE`, `COMMENT`), and several fields are accepted only when they carry the same text. The second stop of the same turn (`stop_hook_active`) is released. With the switch unset or any value other than `1`, the gate module is not loaded and the stop output is unchanged.

### PreCompact

Fires immediately before context compaction.

| Script | Role | Timeout |
|--------|------|---------|
| `pre-compact.mjs` | Preserves state before compaction | 10s |

Saves the state checkpoint before compaction runs because the context window is full. The checkpoint captures active mode states, TODO counts, background job status, and durable plan anchors (PRD/boulder references). After compaction, the `SessionStart` hook (`source: "compact"`) restores the newest matching checkpoint into context so OMC-owned plan detail survives compaction (issue #3730). `PreCompact` does not send the project memory or wiki index to the compaction summarizer; `SessionStart` injects them from disk on every source, including `compact`.

When the compaction start notice is switched on, `PreCompact` also sends a `compact-start` notification through a detached child. The notice is off by default. It is switched on by `OMC_NOTIFY_COMPACTION=1` or by `events.compact-start.enabled` in the notification config, at any verbosity level. With the switch off, `PreCompact` spawns nothing for it. `OMC_NOTIFY=0` turns it off.

### Stop

Fires when Claude finishes a response.

| Script | Role | Timeout |
|--------|------|---------|
| `context-guard-stop.mjs` | Blocks Stop to suggest `/compact` at `OMC_CONTEXT_GUARD_THRESHOLD` (default 75%) | 5s |
| `workflow-drift-guard.mjs` | Blocks narrow structured-question and fake-completion drift, and with `OMC_PLAN_TURN_GUARD=1` a plan-mode turn that ends with neither AskUserQuestion nor ExitPlanMode | 10s |
| `persistent-mode.mjs` | Maintains active mode state (ralph, team, etc.) | 20s |
| `code-simplifier.mjs` | Auto-simplifies modified files (opt-in) | 10s |

The Stop guard is independent of `omcHud.thresholds` and `omcHud.contextLimitWarning` in `settings.json`. Set `OMC_CONTEXT_GUARD_THRESHOLD` to an integer from 1 to 94. Invalid values, including 95 and above, fall back to 75. The guard blocks at most twice per session and allows Stop at 95% usage or higher to avoid a compaction deadlock.

To disable only this guard, set `OMC_SKIP_HOOKS=context-guard-stop` or append `context-guard-stop` to your existing comma-separated `OMC_SKIP_HOOKS` list.

`persistent-mode` injects a reinforcement message like "The boulder never stops" when an active execution mode is running, prompting continued work. A fresh unconfirmed ultragoal is exempt while Claude `/goal` confirmation is pending; confirmed runs remain fail-closed.

Two more places read the context percentage. Both are silent when they find no value:

- **Stop valve in `persistent-mode`.** Before any mode can block a stop, the hook reads the last 4 KB of the transcript. When the last `"context_window"` and `"input_tokens"` numbers there give 95 % or more, the stop is let through. It reads only the transcript, not the hook payload or the HUD cache.
- **Context guard without HUD memory.** `context-guard-stop` (blocks the stop at 75 %, `OMC_CONTEXT_GUARD_THRESHOLD`, at most twice per session; lets it through at 95 %) and the context warning of `post-tool-verifier` take the percentage from the transcript, then from the hook payload's `context_window`, then from the HUD stdin cache (`hud-stdin-cache.json` in the session state, read through the plugin's built `dist/`). When none of the three has a value, the Stop guard counts 0 % and lets the stop through, and the warning is not shown. A session without HUD memory therefore gets no context warning from these hooks.

#### Plan turn guard (`scripts/lib/plan-turn-guard.mjs`)

Opt-in with `OMC_PLAN_TURN_GUARD=1` (off by default; with it unset nothing is recorded and the Stop output is unchanged). A plan-mode turn of the main thread should end with a question through AskUserQuestion or with a plan through ExitPlanMode. `keyword-detector.mjs` records the prompt id and whether the prompt ends with `?`, `pre-tool-enforcer.mjs` records the last main-thread tool call of each plan-mode turn, and `workflow-drift-guard.mjs` blocks a Stop that follows neither. Subagent tool calls are not recorded. A Stop with `stop_hook_active: true` is never blocked and does not count. Each prompt is blocked at most twice; the count is kept per prompt id, not per run of consecutive Stops.

The state is `<state root>/state/sessions/<session>/plan-turn.json`, one entry for the latest prompt. A new prompt replaces it. The standalone hook templates (`templates/hooks/keyword-detector.mjs`, `templates/hooks/pre-tool-use.mjs`) do not record the prompt or the tool, and a standalone install never runs `workflow-drift-guard.mjs`, so the guard never blocks there.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_PLAN_TURN_GUARD` | (unset) | Only `1` enables the guard. Any other value leaves it off. |

### SessionEnd

Fires when a session ends.

| Script | Role | Timeout |
|--------|------|---------|
| `session-end.mjs` | Saves session summary, sends callback notifications | 30s |

Saves agent activity, token usage, and other session data to `.omc/sessions/`. If configured, sends completion notifications via Discord, Telegram, or Slack.

#### Last reply in session-idle notifications (`OMC_NOTIFY_LAST_REPLY`)

Opt-in. Set `OMC_NOTIFY_LAST_REPLY=1` to send the first 1500 characters of the last assistant reply in the `session-idle` notification, token-redacted, and in the `{{lastAssistantMessage}}` template variable. The reply is sent only at a verbosity that shows the tmux pane tail (every level except `minimal`); it then replaces the tail. The reply is shown in a code block, so its Markdown does not break the message (a ``` inside the reply is written as `'''`). The reply leaves the machine with the message, so it stays off by default. With the variable unset, the payload and the message are the same as before the switch existed: the pane tail is sent and no reply is sent. The template variable renders empty while the switch is off.

#### Key-shape redaction (`src/notifications/redact.ts`)

Opt-in masking for the strings that `redactTokens` produces (notification and reply-listener log lines). Set `OMC_REDACT_KEY_SHAPES=1` to enable it. Without it `redactTokens` returns exactly what the regex rules return. With it the function also masks, in a linear-time scan: keys with the prefixes `sk-` (8 or more following characters), `sk_live_`, `sk_test_`, `rk_` (16), `AIza`, `gsk_`, `xai-`, `hf_` (20), JWTs (shown as `eyJ***`), and `NAME=value` or `NAME: value` assignments whose name (a run of letters, digits and underscores of any length) contains `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASS`, `PWD` or `CREDENTIALS`. The name match is a plain substring match, so `COMPASS=` and `PASSED=` values are masked too. A quoted value is masked up to the matching quote on the same line, or up to the end of the line when the closing quote is missing (a truncated preview); in double quotes a backslash escapes the next character except a line break, in single quotes it is literal. A bare value ends at a space, tab, line break, quote, `&`, `;`, `|`, `,`, `)` or `}`. Quotes, `]` and `[index]` parts of any length, with spaces and tabs around them, may stand between the name and the separator, however far apart they are. A `[` is read both ways, as the start of an index (skipped up to the next `]`) and as an ordinary character, so an index that swallows the separator (`PASSWORD[=x ]`) cannot hide the value. A `[` followed by a quoted key is also read as an index that ends at the first `]` after the closing quote, so a `]` inside the key (`CREDENTIALS["a]b"]=x`) does not end the index. Nothing in the scan has a length limit that leaves a value visible: names, indexes and the distance between name and separator are read to their real end, and the cost stays linear. Every word boundary is examined by all three rules (prefixed keys, JWTs, assignments) on its own, so a rule that has matched cannot hide another one: `hf_` followed by a long name and `=value` has both the name and the value masked, a name that follows a key (`sk-...-PASSWORD=x`) is masked, and so is the value of an assignment whose name sits inside the value of an earlier one (for example when a quote that opens the next value is taken as the closing quote). Masks that overlap are merged. The regex rules and the scan all look at the original text, and their masks are applied together, so a regex rule that changes part of an assignment cannot hide its value: `ghp_PASSWORD=canary` becomes `ghp_****=****`. Where a rule and the scan mask overlapping parts, the larger mask wins and the visible prefix is lost: `token=xoxa-****` becomes `token=****`, and `sk-ant-api03-...` is shown as `sk-****`. The minimum lengths above say what a key or a JWT is, and they assume text that has not been changed before it is redacted: the reply listener redacts the whole reply before it cuts the 50-character preview in its log line and before it doubles the backslashes of the text it types into the pane (a doubled backslash would end a quoted value early; the error text of a failed `tmux send-keys`, and of a failed `herdr agent prompt` that printed nothing to stderr, is the command line of the process and so holds the typed reply in the form that the command line has: with the escapes added and, for a `tmux` that is a `.cmd` or `.bat` wrapper on native Windows, quoted by `quoteForCmd`, which doubles every `"` and `%` and so ends a quoted value early too; the typed reply is masked as it was written wherever it stands in such a text, in each of those forms; the typed reply is cut at `maxMessageLength`, so what is put in its place is the whole reply, redacted first and cut afterwards at the same limit, which masks a key that runs over the cut; and the text then gets its escapes undone before it is redacted as a whole; in the stderr of a failed `herdr agent prompt` the typed reply is masked in the same forms, and the rest of the stderr is redacted as `herdr` wrote it), and it redacts the whole error output of a failed `herdr` command before it cuts the 300 characters that go into the log (with the switch off the reply and the error output are cut and escaped first, so the output does not change). Text that a component has already cut or rewritten before it reaches `redactTokens` can still leave a fragment that is too short to be recognized, and a tool that prints the typed reply in a form other than those above (another quoting, say) is not covered.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_REDACT_KEY_SHAPES` | (unset) | `1` enables the key-shape masking above. Any other value leaves it off. |

#### Time envelope (`scripts/keyword-detector.mjs`)

Opt-in line of local time for every user turn. Set `OMC_TIME_ENVELOPE=1` and the `UserPromptSubmit` hook adds one line to `hookSpecificOutput.additionalContext`, the text the model sees, for example `[time] Wed 2026-12-16 23:45:10 CET (Europe/Berlin)`. From the second prompt of a session on, the line ends with the time since the previous prompt of that session: `+30s`, `+4m`, `+2h`, `+3d` (days from 48 hours on). The last prompt time of each session is kept in `<state root>/state/time-envelope/<session_id>.json`; a session id that is not a plain name (letters, digits, `_` and `-`) gets no suffix and no state. A state file that cannot be read or written leaves the line without the suffix; the hook still runs. The line is added to the context of the current turn only; earlier messages are not changed.

`OMC_USER_TIMEZONE` names the IANA zone for the line (for example `Europe/Berlin`). Without it, or when the name is not a zone, the host zone is used.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_TIME_ENVELOPE` | (unset) | `1` adds the time line to every user turn. Any other value leaves it off. |
| `OMC_USER_TIMEZONE` | (unset) | IANA zone name for the time line. Read only while `OMC_TIME_ENVELOPE=1`. |

---

## Core Hooks

### Core Hook Details

#### keyword-detector

Detects magic keywords in user prompts and invokes the corresponding skill.

- **Event**: UserPromptSubmit
- **Behavior**: Sanitizes the prompt (removes code blocks, URLs, file paths) then matches keyword patterns
- **Conflict resolution**: cancel has highest priority, then ralph > autopilot

- **Safety**: Disabled inside team workers to prevent infinite spawning

See the [Magic Keywords](#magic-keywords) section for the full keyword list.

#### workflow-drift-guard

Plugin-only: the standalone install (`omc install`) registers no drift guard and ships no copy of it, so a standalone install never blocks on this rule. Blocks only deterministic recurring workflow drift at the Claude Code `Stop` lifecycle point. The boundary follows the official Claude Code [hooks reference](https://code.claude.com/docs/en/hooks): Stop hooks receive `last_assistant_message`, may return `decision: "block"` with a `reason`, and must account for `stop_hook_active` to avoid self-reinforcing loops. Plugin/Hookify installs follow the official Claude Code [plugins reference](https://code.claude.com/docs/en/plugins-reference): plugin hooks can live in `hooks/hooks.json` at the plugin root and respond to the same lifecycle events as user hooks.

- **Event**: Stop
- **Behavior**: Blocks only a supported, local selection fork in the final assistant message. The block reason directs Claude to use `AskUserQuestion` with 2–4 options and `allowOther` unless free-form input is unsafe.
- **Fake completion guard**: Unchanged. It blocks only when the final assistant message claims completion and changed code adds deterministic blockers (`test.skip`/`.only`, placeholder TODOs, unimplemented throws, placeholder returns, or explicit stub/placeholder implementations).

##### Closed selection evidence

The decision classifier is stateless and final-message-local. `last_assistant_message` takes precedence; only when it is absent does it use `lastAssistantMessage`, `message`, `output`, `response`, then `text`. It does not use transcript content, prior `AskUserQuestion` calls, firing history, counters, cooldowns, or session state. It masks recognized non-prose before extracting the final unmasked question and blocks only when exactly one of these three source-associated evidence forms independently establishes selection intent and at least two known-live alternatives:

1. **Direct binary question**: either a bare `<single name> or <single name>?` with exactly one top-level ASCII ` or ` delimiter, `Would you prefer <1–6-token named operand> or <1–6-token named operand>?`, `Do you prefer <1–6-token named operand> or <1–6-token named operand>?`, or `Should I <1–8-token action operand> or <1–8-token action operand>?`. Unsupported prefixes, polarity/auxiliary forms, duplicate alternatives, multiple delimiters, or `and`/`or` grouping are not inferred.
2. **One exact adjacent setup plus one selection closer**: the final question must immediately follow exactly one supported setup sentence and use an exact closer: `Which [option|approach|path|one] should I [choose|use|take]?` or `Which should I [choose|use|take]?`. A named setup enumerates exactly two (`C and C`), three (`C, C, and C`), or four (`C, C, C, and C`) candidates. Its `ENUMERATION` core ends in exactly `are viable options`, `are viable`, `are options`, or `were considered`. The full setup is then exactly `<ENUMERATION>.`, `<ENUMERATION>; <C> is|was <status>[ and <C> is|was <status>].`, `<ENUMERATION>; only <C> remains.`, `<ENUMERATION>; the other module is unchanged.`, `<ENUMERATION>, or <paste|provide|enter> the exact <operand>.`, or `<ENUMERATION>, or describe <operand>.` Named liveness statuses are exactly `ruled out`, `eliminated`, `discarded`, `not viable`, `no longer an option`, `already chosen`, `already selected`, and `already resolved`. A named candidate is 1–4 exact `NAME_TOKEN`s (`[A-Za-z0-9][A-Za-z0-9._/+:-]*`) separated by one ASCII space, after at most one balanced outer emphasis pair is removed. The parser enumerates every full-string syntactic parse before normalization; zero or multiple parses pass. Only after one parse is established are normalized duplicate identities collapsed, and only compatible states may merge—conflicting duplicate states are unknown and pass.
3. **One exact contiguous option list plus one selection closer**: at least two supported `- `, `* `, `+ `, numeric (`1.`–`9.`), or alphabetic (`A.`–`Z.`/`a.`–`z.`) items must be contiguous and directly followed by that closer; blank lines are allowed only between items. Items may use only the exact eliminated-status suffixes `ruled out`, `eliminated`, `discarded`, `not viable`, or `no longer an option`, in an em-dash or parenthesized form. Any other marker, suffix, or intervening non-item prose passes.

All candidate-bearing records use the same rules. Empty candidates and exact `this`, `that`, `it`, `something`, `yes`, `no`, and `not` do not count; valid candidates start live; exact supported statuses can eliminate them; and exact `only C remains` keeps that candidate live while eliminating its named peers. A record blocks only with at least two unique, substantive, known-live identities after compatible duplicate collapse. An unlinked, ambiguous, conflicting, or unknown candidate state passes.

An offered candidate normalized exactly as `other` or `other/free-form` always takes precedence and makes its binary, named-setup, or list record pass. The named-setup free-form productions (`or paste`, `provide`, or `enter the exact …`, or `describe …`) also pass. Conversely, the exact local suffix `; the other module is unchanged.` is ignored non-evidence: it neither supplies an alternative nor triggers the `Other` escape.

Cardinality is candidate-free: exact `I found two viable [paths|options|approaches].`, `There are two viable [paths|options|approaches].`, and `Two viable [paths|options|approaches] remain.` setups establish a minimum of two live alternatives when directly paired with a selection closer. The only reduction is the exact matching-noun sentence `<I found|There are> two viable <plural>, but one <singular> <is|was> <status>.`; its status may be `ruled out`, `eliminated`, `discarded`, `not viable`, `no longer an option`, `resolved`, `already chosen`, `already selected`, or `already resolved`, including `was resolved`. That makes cardinality unknown and passes unless the exact matching-noun re-establishment sentence `One <singular> <is|was> <status>; two viable <plural> remain.` restores two. `Only one path|option|approach remains.` creates no cardinality evidence. The guard never invents candidate names from cardinality.

Ambiguous-regex and malformed-ternary uncertainty is bounded to the current physical line using half-open UTF-16 source ranges. Uncertainty intersecting or following a record passes; uncertainty ending before the record does not suppress it. Unlisted syntax, malformed or overlapping parses, unsupported open-input wording, uncertain boundaries, and any attempt to combine candidates, cardinality, liveness, intent, or free-form evidence across records all fail open.

- **Unchanged pass behavior**: Free-form/`Other` cases, TODO/stub markers without a completion claim, `stop_hook_active` re-entry, environment skips, and exception handling fail open as before.
- **Minimal safe boundary**: Worktree/session continuity remains SessionStart guidance plus existing mode-state restoration because a generic Stop hook cannot safely infer that the assistant is in the wrong branch or has lost context without overblocking valid work.

#### persistent-mode

Enforces continuation when an execution mode is active. This is the hook that keeps skills like autopilot, ralph, and team running.

- **Event**: Stop
- **Behavior**: Checks `.omc/state/` for active mode state files. If any current mode (ralph, ultragoal, autopilot, team) or legacy/retired state (ultrawork, pipeline) is active, injects a reinforcement message to prevent Claude from stopping.

- **Reinforcement message**: "The boulder never stops" — prompts Claude to continue working
- **Staleness check**: States older than 2 hours are treated as inactive to prevent stale state from blocking new sessions
- **Notification**: Sends Discord/Telegram/Slack notification on first stop (if configured)
- **Cancel**: Use `/oh-my-claudecode:cancel` to deactivate modes

> **Note**: autopilot, ralph, and team are **skills** (invoked through their current skill surfaces), not hooks. Legacy/retired `ultrawork` and `pipeline` state is cleanup-only and must never be invoked or reactivated. The persistent-mode hook enforces continuation by blocking the Stop event.

#### accounts-notice (`accounts-notice.mjs`)

Runs on `Stop`, `UserPromptSubmit` and `StopFailure`. Only in an account session (`OMC_ACCOUNTS_STATE_DIR` set; otherwise no output): shows each account change of the session once as a `systemMessage`, restarts a stopped account gateway on `UserPromptSubmit`, and on `StopFailure` records the error in `accounts/failures.jsonl` and returns a `terminalSequence` (the only output that event shows); the row's `worker_id` is `OMC_ACCOUNTS_WORKER_ID`, which a Claude worker of the account pool gets for each start. A `rate_limit` in a session without the gateway (no `OMC_ACCOUNT_POOL`) also writes `accounts/notices/<session>.json` (the account that hit the limit, the next free account and the `--resume-on` command) and puts that command in the terminal's window title; `Stop` removes the notice. `failures.jsonl` rotates at 1 MB, keeping its newest half; `omc provider-accounts status` lists the last three failures of each account. A cursor write removes the cursors of sessions untouched for 30 days; a session without a cursor shows only the changes of those 30 days. See `docs/PROVIDER-WORKERS.md`.

#### budget-guard (`budget-guard.mjs`)

Enforces `OMC_RUN_BUDGET_TOKENS` for unattended sessions: when an active unattended mode (ralph, autopilot, team, ultragoal) is running and the session's token spend crosses the budget, the hook blocks the Stop event and sends the model back to finish with a resumable budget report.

On a Stop re-entry (`stop_hook_active` or `stopHookActive`), it records a pass and never blocks again, avoiding a self-reinforcing loop.

- **Event**: Stop
- **Token accounting**: sums the latest usage snapshot for each assistant message in a bounded tail (2 MB) of the session transcript, including cache tokens. Repeated records are deduplicated by `message.id`, falling back to `requestId`; records without either ID are counted individually. The bounded tail can undercount a long session. A missing or unreadable transcript degrades to a logged pass; the hook never blocks on absent evidence.
- **Rollout (tri-state, mirrors the jev off/shadow/active protocol)**: `OMC_BUDGET_ENFORCE=off` does nothing; `shadow` (default) logs judgments to `.omc/state/enforcement/shadow.jsonl` and never blocks or warns; `active` warns at 90% (system message) and blocks at 100% (exit 2, budget-report contract in the refusal).
- **Evidence**: every judgment is appended to the shadow log (`{ts, rule, mode, outcome, detail, latencyMs}`) — the promotion evidence for moving the default from shadow to active. A rule promotes only after enough samples with zero false blocks.

#### Ultragoal Stop progress release (`scripts/lib/jev-progress.mjs`)

Opt-in. Set `OMC_JEV_STOP_PROGRESS=1` to let the ultragoal Stop block release after a series of blocks without progress, instead of blocking until the reinforcement cap (`max_reinforcements`, default 50). Without the variable the Stop block, its counter and its output are exactly as before, and no progress state is written. The exception is a state that names its plan (`plan_id`, written by the CLI): its terminal judgement reads that plan's own `resolved` verdict, as written by the CLI, and ignores superseded goals.

With the switch on, every Stop block of an active ultragoal session is judged in this order:

1. **Acknowledged blocked exit**: a line of the last assistant message that starts with `BLOCKED:` (after optional markdown marks) followed by a reason of at least 20 characters releases the Stop. The reinforcement counter is not spent and the state file is not rewritten. Placeholder reasons (starting with `<`, or the template sentence) do not count. Every block message tells the model about this form.
2. **Capped review refusal**: while the last `final_review_failed` row of the plan ledger is the capped refusal of the review blocker ceiling and no later row resumed the work, the Stop is released with a system message that hands the remaining blockers to the user. This release writes no `denials.jsonl` row.
3. **Human-blocked classification**: while the last `blocker_classified` row of the plan ledger is `human_blocked` for the active goal and no later row changed that goal's state, the Stop is released and a `stop-acknowledged-exit` row is written to `denials.jsonl`. The ledger is the one of the plan the state names (`plan_id`), or the legacy `.omc/ultragoal/ledger.jsonl` without one.
4. **Progress condition**: the calls since the previous Stop block are classified from the transcript tail (the last 2 MB). The work-state hash (`git status --porcelain` over only the paths this session saved, plus the number of goal state-change rows in the ledger of the resolved plan (`.omc/ultragoal/ledger.jsonl` without a plan): `goal_started`, `goal_completed`, `goal_failed`, `goal_review_blocked`, and `steering_accepted` for a kind other than `annotate_ledger`; notes, rejected steering and blocker classifications do not count) is compared with the one saved at the previous block. Progress resets the series. A failed or timed-out `git` call keeps the previous part of the hash.
5. **Release**: more than 6 consecutive blocks without progress (the 7th) release the Stop with a system message that names the block count. The reinforcement counter is not bumped on a release, and the series stays saved, so later blocks release again until progress returns. The existing cap releases with a message when it is reached.

A call is judged once, from its result: a call whose result is not in the transcript yet is not counted. It counts as progress when it saves a path this session had not saved yet (Write, Edit, MultiEdit, NotebookEdit; a save that reports an error saved nothing), prints a test summary that beats the best passing or lowest failing count seen, fails with an error signature not seen before, succeeds after the same tool call with the same input failed, or runs for 60 seconds or longer. Reads, searches, todo-list edits, repeated errors, further edits of an already saved path and calls whose result carries a guard-denial marker (a bracketed token with `denied` or `denial`, a 16-hex-digit id and `#<counter>`) are not progress, and a denied save does not remember its path; a denial overrides every other sign.

The state lives under `stopProgress` in `ultragoal-state.json`: the work-state hash and its parts, the block series, the total number of blocks, and the classifier accumulator (newest 64 entries per list). A broken or missing state restarts the series, and an unreadable transcript counts as no data, so a dependency failure never traps the session.

With the switch on, a Stop that arrives with `stop_hook_active` is also released with an explicit system message instead of silently.

With the switch on, the ultragoal releases at 7 blocks without progress, at the reinforcement ceiling and on the acknowledged blocked exit also write a `release` row to `denials.jsonl` (see the journal of the [denial counter](#denial-counter); `guard` is `ultragoal-stop`, `result` is `passed`, `reason_code` is `timeout` for the release at 7 blocks and for the ceiling, and `stop_release` otherwise), followed by an `end` row that closes the series. Other releases, including the one for `stop_hook_active`, write no row; the background-wait release writes only its `release` row. The `action` of the rows is `stop-progress-release`, `stop-step-limit` or `stop-acknowledged-exit` for a release, `stop-background-wait` for the background-wait release (no end row), and `step-budget` or `blocked-with-reason` for the end. Rows go to `OMC_JEV_LOG_DIR`, or `<state root>/state/jev` when that is unset; a failed write never changes the Stop.

A provider process (`OMC_PROVIDER` is set, see [Provider workers](PROVIDER-WORKERS.md)) is not released at the 7th block. It gets a block whose reason starts with `[ULTRAGOAL: BLOCKED]` and asks for the `BLOCKED:` line, the series stays saved past the threshold, and every such block spends the reinforcement counter, so the series ends at the cap with the usual release message and the `stop-step-limit` and `step-budget` rows. An acknowledged blocked exit still releases the Stop.

Two further switches apply to the ultragoal Stop block. `OMC_JEV_STOP_BACKGROUND_WAIT=1` works only inside the progress branch, so `OMC_JEV_STOP_PROGRESS=1` is needed too: a Stop whose payload waits on the session's own background work (`background_tasks` or `session_crons` is non-empty; an array, an object or a positive count are all read) is released with a system message, and the block counter is not spent. That release does not write the progress state and writes one `release` row with `action` `stop-background-wait` and no `end` row. `OMC_JEV_STOP_CONTEXT_OUTPUT=1` puts the text of the ultragoal Stop block (the reinforcement block and the `[ULTRAGOAL: BLOCKED]` block) in `hookSpecificOutput.additionalContext` with `hookEventName` `Stop`, instead of `reason`; the decision stays `block`. Without it the output is `{ "decision": "block", "reason": ... }` as before.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_JEV_STOP_PROGRESS` | (unset) | `1` enables the acknowledged blocked exit, the progress condition and the release after 6 blocks without progress for the ultragoal Stop block. Any other value leaves the Stop block unchanged. |
| `OMC_JEV_STOP_BACKGROUND_WAIT` | (unset) | `1` releases a Stop that waits on the session's background work without spending the block counter. Needs `OMC_JEV_STOP_PROGRESS=1`. Any other value leaves the progress branch unchanged. |
| `OMC_JEV_STOP_CONTEXT_OUTPUT` | (unset) | `1` puts the ultragoal Stop block text in `hookSpecificOutput.additionalContext` instead of `reason`. Any other value keeps `reason`. |

### Mode State Management

Execution mode hooks manage state files in the `.omc/state/` directory.

```json
{
  "active": true,
  "started_at": "2025-01-15T10:30:00Z",
  "prompt": "ralph implement auth",
  "session_id": "abc123",
  "project_path": "/path/to/project",
  "iteration": 0,
  "max_iterations": 10,
  "linked_ultrawork": false,
  "last_checked_at": "2025-01-15T10:30:00Z"
}
```

The `linked_ultrawork` field is a legacy state field retained for compatibility with retired state files; it is not an invocable mode.

When a session ID is present, state is stored in session scope under `.omc/state/sessions/{sessionId}/`.

#### ultragoal-state.json lifecycle

`ultragoal-state.json` is the session-scoped Stop/PreToolUse guard for `$ultragoal` runs. The durable plan and audit trail remain `.omc/ultragoal/goals.json` and `.omc/ultragoal/ledger.jsonl`; the state file only records the active runtime guard.

- **Location**: `.omc/state/sessions/{sessionId}/ultragoal-state.json` when a Claude session id is available; legacy fallback is `.omc/state/ultragoal-state.json`.
- **Active fields**: `active: true`, `session_id`, `project_path`, `started_at`, `last_checked_at`, `current_phase`, optional `claude_goal_objective`, `reinforcement_count`, `awaiting_confirmation`, and `awaiting_confirmation_set_at`.
- **Pending confirmation**: a fresh unconfirmed state is exempt from both Stop reinforcement and matching-`/goal` PreToolUse enforcement. Freshness requires `awaiting_confirmation: true` and a timestamp age in `[0, 2 minutes)`; a non-empty `awaiting_confirmation_set_at` is authoritative, while an absent or blank value may fall back to `started_at`. Invalid, future, or expired timestamps fail closed.
- **Stop hook**: after confirmation, reinforces only when the state is active, fresh (within the normal 2-hour mode-state freshness window), session-matching, and project-matching. Terminal phases (`complete`, `completed`, `done`, `all-done`, `failed`, `cancelled`) and all-done `.omc/ultragoal/goals.json` plans are ignored.
- **PreToolUse guard**: after confirmation, tools are denied unless the hook can see a matching active Claude `/goal` snapshot. Use `ALLOW_ULTRAGOAL_WITHOUT_GOAL=1` only as an intentional local bypass.
- **Completion**: after the final quality gate and ultragoal checkpoint, mark the state inactive or run `/oh-my-claudecode:cancel` so the state file is cleared with other workflow state.

#### Canceling a Mode

```
cancelomc
```

or

```
/oh-my-claudecode:cancel
```

`cancel` removes state files for all active modes: ralph, autopilot, team, and any others; it also clears legacy/retired `ultrawork` state.

#### Git Guardrails (`git-guardrails.mjs`)

A PreToolUse hook (matcher: `Bash`) that checks shell command positions and blocks destructive Git operations from agent-driven Bash calls with an authority message. It scans commands separated by shell chains and newlines, so a destructive command is still blocked when it follows a safe command. Quoted arguments and ordinary text commands such as `echo git push` are not mistaken for Git invocations. Git's global options before the subcommand are skipped, including `-C <dir>`, `-c key=value`, `--git-dir`/`--work-tree` (in `=` or separate-word form), `--no-pager`/`-P`, and the other flags `git help git` lists, so `git --no-pager push` is blocked like `git push`. A destructive subcommand is also blocked when a redirection sits next to it or between two words (`git push>/dev/null`, `>/dev/null git push`, `git reset 2>&1 --hard`, `git reset >|x --hard`), when it is written as an ANSI-C or locale-quoted word (`git $'push'`, `git $'\x70ush'`, `git $"push"`; the escapes of an ANSI-C word are decoded as bash decodes them, and a word whose escapes do not decode is refused as `ambiguous ANSI-C word to inspect` when it is the command, the subcommand, a word before the subcommand or an argument of `reset`, `clean`, `branch`, `checkout` or `restore`), when a brace group or a descriptor variable comes before it (`{ git push; }`, `{fd}>x git push`), or when the splitter misreads an escaped quote in an ANSI-C word, a here-document body, a nested backtick or a process substitution (`echo $'\''; git push`, `git clean <(true) -fd`). The substitutions read by the second detector are those in these places: the body of an unquoted here-document, also after an apostrophe in that body; a backtick substitution; an arithmetic expansion (`$((...))`, `$[...]`) or an arithmetic command (`((...))`); an array assignment or extglob group (`a=(...)`), closed or not, with its process substitutions wherever they stand (in an array assignment a `#` that starts a word at the level of the group begins a comment to the end of the line, as in bash, and that text is not read, and a backslash-newline does not change where a word starts; inside a parenthesis nested in the group, such as an extglob `@(...)`, `#` is a character; in an extglob group outside an array assignment, as in `echo @(# ...)`, `#` is a character too); the word after a here-string (`<<<`); the expansions inside `$((...))`, `((...))` and `$[...]`, where a single quote is data (bash treats the expression as if it were within double quotes); the end of each of these is found twice, with the quote as data and with the quote as a quote, and when the two ends differ, or when the scan of `$((...))` or `((...))` is cut before an end (at 2000 characters, by the budget of the text, which the backtick texts in it and the `$[...]` probes share, or at the end of the text) or an unclosed `$[...]`, or one the budget cuts, has no end, the text is refused with the label `ambiguous arithmetic end to inspect` (after an apostrophe in an unquoted here-document body, as in `cat <<EOF`, body `don't`, then `echo $[ ']' ]; git push origin main`, for example); a backslash-newline inside the opener of `$[`, `$((` or `((` (`$\` then a newline then `[`), which bash joins and this lexer does not, is refused with the same label where it stands; a backslash-newline in the text read for the end of `$((...))` or `((...))`, inside the expression or between its two closing parentheses, which bash joins into the end and this lexer does not, is refused with the same label (`echo $(( '$(git push origin main)' )`, a backslash-newline, `)`, for example; an expression with a backslash-newline inside it, `echo $((1+`, a backslash-newline, `2))`, is refused by the same rule, as a cost); a backslash-newline between `$` and an apostrophe (`$\` then a newline then `'`), which bash joins into an ANSI-C word, is refused with the same label where it stands; a double-quoted string inside the expression is read the same way in both readings; and the expansions inside `${...}`, where a single quote is data in a double-quoted string or in an unquoted here-document body. A `<(` or `>(` in an unquoted `${...}` is refused with the arithmetic label too, because bash may run the substitution there and the tokenizer does not read it; in double quotes, in a here-document body and in an arithmetic expansion the same text is not refused. A quoted here-document body is data and is not read. The splitter takes no substitution after a `$(` or a backtick that it cannot close (an apostrophe in a here-document body inside it is one case), so from that point on the second detector reads the text: a `git push` in the quoted body of a here-document inside `"$(...)"`, as in `git commit -m "$(cat <<'EOF' ... EOF)"`, is data and is allowed, while a command after the unclosed point is still blocked. A text nested deeper than the tokenizer limit (64 levels; each double quote, `${...}`, `$[...]`, `$((...))`, `((...))`, backtick, `$(...)` and `<(...)` counts as one) is refused by this guard whatever it holds, with the label `nest too deep to inspect`, unless the splitter finds a git command in it first, in which case that command's label is shown. A here-document delimiter with an ANSI-C escape this guard does not decode, or with a backslash-newline that bash joins into it, is refused with the label `ambiguous here-document delimiter to inspect`, as is an unquoted here-document whose backslash-newline bash joins into the closing line (the same label); a here-document with no closing line, at any depth, is refused with the label `unterminated here-document to inspect`, whatever the rest of the text holds. The /dev guard refuses the same texts with the same labels, except the unclosed here-document, which the shell checks deny only when `bash -n` warns about it or `bash -n` is not trusted (see the `heredoc` check in the Shell Checks table below). Not read, and not blocked: `coproc git push origin main` (the command-start rule does not know `coproc`); the body of a here-document that is fed to a shell, as in `bash <<'EOF'` with `echo $'\''` in the body; and a command text held in a quoted argument of an arithmetic evaluation, as in `[[ 'a[$(git push origin main)]' -eq 0 ]]`, `let 'a[$(git push origin main)]=1'`, `printf -v 'a[$(git push origin main)]' x` and `declare -i x; x='a[$(git push origin main)]'`. Not read: a substitution that exists only as the value of a variable until it runs, as in `x='$(git push origin main)'; eval "echo $x"`.

- **Enable**: Set `OMC_GIT_GUARDRAILS=1` to enable in any session. The guard also auto-enables when the canonical state resolver finds an active ralph, autopilot, team, or ultragoal state owned by the current session. If the payload has no session ID, auto-enable fails open rather than borrowing another session's legacy state. `OMC_GIT_GUARDRAILS=0` disables both activation paths; otherwise the hook fails open when no active mode is found. The exception is a team worker under the team PR flow (`OMC_TEAM_PR_FLOW=1` with `OMC_TEAM_WORKER`): its PR flow check runs whatever the variable says, see [Team worktree mode](TEAM-WORKTREE-MODE.md).
- **Blocked operations**: non-dry-run `git push`, `git reset --hard`, non-dry-run `git clean -f/--force`, forced branch deletion (`git branch -D`, `-d --force`, or `--force --delete` in either order), and `git checkout .` / `git checkout -- .` or `git restore .` (working-tree discard), and the omc commands that discard work: `omc checkpoint rollback --force`, `omc graph approvals decide ... --rollback <id> --force`, and `omc undo` (run as `omc`, `oh-my-claudecode`, `omc-cli`, `npx omc` or `npx -p oh-my-claude-sisyphus omc` (the npm package is `oh-my-claude-sisyphus`), `bunx`, `npm exec`, `pnpm dlx`, or as `node` or `bun` running the plugin's `bridge/cli.cjs` or `bin/oh-my-claudecode.js`, also behind the wrappers). A rollback without `--force` passes: the command refuses a dirty tree itself, and a clean tree has no uncommitted work to lose. The hook ignores Git option-looking arguments after `--`; those are refspecs or pathspecs, not options. A wrapper in front of git (`timeout`, `nice`, `xargs`, `eval`, `sh -c`, `env -S`, `sudo -s`, `find -exec`, and the others in `scripts/lib/shell-wrappers.mjs`) is skipped with its options or has its words read where they stand, so the destructive form behind it is blocked too. Under `xargs` and `parallel` the input can complete the command, so `reset`, `clean`, `branch`, `checkout` and `restore` are refused whatever their words, a shell with no `-c` (`xargs sh`), since the input is its script or the files it names, and a `parallel` with no command before its input, since the input is the command. A `parallel` (and its alias `sem`) is refused when any of its words holds git, as the command, a value or an option, since a value can become the subcommand or an option; with a source the guard does not read (`::::`, `-a`, `--pipe`, `--arg-sep`, or no source at all) its first word must be a plain program, and a replacement definition (`-i`, `-I`, `--replace`, `--er`) refuses a command word that the value of the definition can change.
- **Safe operations**: `git push --dry-run` / `git push -n`, clean dry-runs (`git clean -n`, including `git clean -n -- -f`), soft resets, non-forced branch deletes (`-d`), and path-specific checkout/restore commands such as `git checkout ./path` and `git restore ./file` pass. Malformed, absent, or command-less payloads fail open. An unset guard variable outside an active mode also fails open after a bounded stdin read; explicit `=0` exits before reading stdin, except under the team PR flow, which reads stdin first.
- **Message**: the hook refuses with “You do not have authority for this operation” and names the two legitimate exits — the user runs it themselves, or explicitly sets `OMC_GIT_GUARDRAILS=0`. When auto-enabled by an active mode, the refusal names the mode.
- **Preserve dirty worktree** (`OMC_PRESERVE_DIRTY=1`, off by default): before a destructive command runs (`reset --hard`, `clean`, `checkout .`, `restore .`), the hook copies the dirty work tree into `<git common dir>/omc-preserve/<stamp>-<random>/`: tracked changes as a stash commit under `refs/omc/preserve/`, `diff.patch`, and the untracked and ignored files the command would remove under `untracked/`. The copy lies outside the work tree and is never reset or cleaned. A branch deletion keeps the branch tips only. `OMC_PRESERVE_DIRTY=require` also refuses the command when the copy is incomplete (a file over `OMC_PRESERVE_MAX_BYTES`, the 15 s budget spent, or a target directory the hook cannot read). The hook runs with a 20 s timeout. Snapshots older than 14 days are pruned.
- **Prove it bites**: before trusting the guardrail in a session, feed it a planted violation once and watch it block (see the `refit` skill's landing rule). An installed guardrail nobody has seen fire is decoration, not protection.

#### Shell Checks (`scripts/lib/shell-checks.mjs`)

Opt-in checks of Bash and PowerShell commands, run by `pre-tool-enforcer.mjs` before the rest of the hook, plus a log of the shell errors that still happen. Set `OMC_SHELL_CHECKS=1` to enable. Without it no hook imports the module and the hooks behave exactly as before. Every check is fail-open: if the module throws, the command runs as if the checks did not exist, and the hook never returns `ask`.

The checks exist because some failures of the Bash tool are silent or misleading. On Windows the Bash tool passes the command to Git Bash as the argument of `bash -c`, inside a wrapper of about 460 characters in which every `'` becomes `'"'"'`. Git Bash cuts that argument after about 8190 characters, so the tail of a long command (usually a heredoc written by an agent) is lost: the result is `unexpected EOF while looking for matching`, or a silently shortened here-document. Git Bash also halves runs of backslashes in the command text (`\\` becomes `\`) except right before a `"`, and bash 5.3.15 in Git for Windows 2.55.0 fails to parse some `$'\r'` constructs inside `"$(...)"`.

| Check | Platforms | Result | What it catches |
|-------|-----------|--------|-----------------|
| `length` | Windows | deny | `characters + 4 x apostrophes + 460` is 7700 or more. The message says to write the script to a file and run it with a short command, or to pass the script to bash on stdin. |
| `cr-parser` | Windows | deny | In one top-level `"..."`, a `$(...)` or `${...}` with a CR-producing `$'...'` (`\r`, `\015`, `\x0d`, `\cM`, `\u000d`) after another `$(...)`. The message names replacements such as `grep -c -P '\r$'`. `bash -n` does not see this bug. |
| `syntax` | all | deny | `bash -n` on the command (stdin, 1 s limit) exits 2 with a parser message. On Windows the text checked is the one Git Bash will see after halving backslashes, and only commands longer than 200 characters are checked, because `bash -n` costs about 110 ms there (p95 about 500 ms). On macOS only a Homebrew bash is used, since `/bin/bash` 3.2 rejects bash 4 syntax; without one the check is skipped. A crashed `bash` or a timeout never denies. |
| `heredoc` | all | deny | A here-document without its closing line (`bash -n` only warns and exits 0). |
| `backslash` | Windows | warn | A run of two or more backslashes not directly before `"`. |
| `dev-path` | all | deny | A command that deletes, moves, overwrites, truncates, re-owns or recreates a path under `/dev` (a deleted or replaced `/dev/null` breaks the whole machine), or a `Write`, `Edit`, `MultiEdit` or `NotebookEdit` call whose `file_path` or `notebook_path` is under `/dev`. See below. |
| `ps-ssh-dollar` | all | warn | PowerShell: `ssh` with `\$` inside `"..."` (`\$` is no escape in PowerShell, so the expansion happens locally). |
| `ps-dev-null` | Windows | warn | PowerShell: `2>/dev/null` outside quotes (it writes to `C:\dev\null`; use `2>$null`). |

The `dev-path` check has no switch of its own: it runs wherever the shell checks run. It reads the tokens of the command, so a path is found inside a list (`;`, `&&`, `||`, `|`, `&`, newline), a subshell or group, `$(...)`, backticks, `$((...))`, `$[...]`, `((...))`, `<(...)`, `bash -c`, `eval` with literal arguments, a here-document or here-string fed to a shell, `ssh` with a remote command, and behind the wrappers `sudo`, `doas`, `env`, `command`, `builtin`, `exec`, `nice`, `ionice`, `nohup`, `timeout`, `stdbuf`, `setsid`, `time`, `coproc`, `xargs` and `busybox` (also with their long options, written in full or as any prefix that is not ambiguous (`sudo --us root rm ...`), and clusters of short options such as `sudo -nu root` and `env -iu NAME`; the options of `xargs` with an optional value (`-l`, `-e`, `-i` and their long forms) take it only attached, so the next word is the command and a cluster of short options ends at such a letter (in `xargs -iL`, `L` is the replace string); the `-f` and `-o` options of the external `time` utility (a bare `time` at the start of a command, after reserved words only (not after an assignment or a redirection), is the keyword of the shell and takes only `-p` and `--`; so is one at the start of a group or a condition after a pipe, `echo x | { time -f %e ...; }`, but not one directly after a pipe or after a wrapper), any number of them in a row, and with the text of `env -S` and `env --split-string` read like `bash -c`, after env's own rule that a backslash and underscore separates arguments; when the text starts with an option of `env` (`-i`, `-u NAME`, `--`, a nested `-S`) or with `time` (a program to `env`, not the keyword of the shell) its words go through the options of `env` again, and a lone `-` is `-i`), and `su -c`, `runuser -c` and `flock -c`. For `mv`, `cp`, `install` and `ln` the target directory is read like getopt: `-t` may end a group of short options (`-sft DIR`) and `--target-directory` may be abbreviated (`--target DIR`). The long options of `sed -i` that the guard reads (`--in-place`, `--expression`, `--file`, `--line-length`, `--follow-symlinks`) are taken as any prefix that `sed` takes (`--i`, `--e`, `--fi`, `--li`, `--fo`). A path that a pipe feeds to `xargs` is taken from `echo`, `printf`, `ls`, `find`, `readlink` and `realpath`; it lands at the end of the arguments or, with `-I`, `-i` and `--replace`, in the place of the replace string, and a file that `find` only compares with (`-newer`, `-anewer`, `-cnewer`, `-samefile`, `-newerXY`) is not passed on. The guard refuses exactly these commands when they change a path under `/dev`: `rm`, `unlink`, `rmdir`, `chattr`, `chmod`, `chown`, `chgrp`, `setfacl`, `setfattr`, `shred`, `truncate`, `touch`, `mknod`, `mkfifo`, `mv`, `cp`, `install`, `ln`, `link`, `rsync`, `dd of=`, `tee`, `sed -i`, `perl -i`, `awk` and `gawk` with `-i inplace`, `find -delete`, `find -exec` and the `find` output options, `mkfs*`, `mke2fs`, `wipefs` (erasing forms), `fdisk`, `sfdisk`, `gdisk` and `parted` (not their listing forms), `tar`, `gtar` and `bsdtar` extracting with `-C` or `--directory`, `unzip -d` (for both, the members named after the archive are joined with the extraction directory, so `tar -C / -xf a.tar dev/null` and `unzip a.zip dev/null -d /` are refused; `tar --strip-components=N` is applied to each member first (a name with a leading slash loses the slash before the components, and `bsdtar` counts that slash as the first component), `-C` applies from its place on, so a member is joined with the directory in force at it and one before the first `-C` stays in the current directory, an extraction to the standard output (`-O`, `--to-stdout`) creates no file and is not checked, an extraction with `-P`, `--absolute-names` or (for `bsdtar`) `--absolute-paths` keeps the leading slash, so without the strip option a member with one is judged by its own name whatever `-C` says and the command is refused when it names no member (the strip option makes the names relative again), the texts that `tar` runs (the compress program of `-I` and `--use-compress-program`, also of `bsdtar` for the long option; `--to-command` (only for an extraction to files, not for `-t`, `-c`, `-O` or `--to-stdout`), the `exec=` action of `--checkpoint-action` and the scripts at the end of a volume of `-F`, `--info-script` and `--new-volume-script` (these three in every mode), all GNU `tar` only, in every form of the value and with the abbreviations the tools take) are scanned like the text of `eval`, the value of every long option with a mandatory value (its full name or any prefix of it, one list per tool; the exact `--checkpoint`, `--list`, `--sparse` and `--xattrs` take none) is not a member, a member that a `--exclude` pattern without a wildcard names (the whole name, or a tail that starts after a slash; only the whole name with `--anchored`) is left out for `tar` and `gtar`, the words from `unzip -x` up to the next option are patterns to leave out and the words after that option are members again (the real tool reads none of them, but then extracts the whole archive), and `unzip -j` drops the directories of the members; `unzip` reads its options before the archive only, so after it every word, also one that looks like an option such as `-P`, `-o` or `-l`, is a member, except `-x` and `-d`), `ed`, `ex` and `red`, and a redirect that writes to it. Other commands that write to a device are not covered: `mkswap`, `blkdiscard`, `losetup`, `cryptsetup`, `mdadm`, `pvcreate`, `hdparm`, `mount`, `sgdisk` and the like. Redirects to `/dev/null`, `/dev/zero`, `/dev/full`, `/dev/random`, `/dev/urandom`, `/dev/stdout`, `/dev/stderr`, `/dev/tty`, `/dev/fd/N`, `/dev/tcp/...` and `/dev/udp/...` (writing to them changes nothing on a device) pass, but `/dev/stdin`, other terminals (`/dev/tty1`, `/dev/pts/N`) and serial ports (`/dev/ttyUSB0`) are refused, because a write to them can reach something real. Reads from `/dev`, `/dev` as the source of `cp`, `install` and `ln`, the listing forms of the partitioners (`fdisk -l`, `parted /dev/sda print`, `wipefs` without an erasing option) and tmpfs scratch files under `/dev/shm/` pass. The one exception is the atomic repair recipe for a broken `/dev/null`, `mknod -m 666 /dev/null.new c 1 3 && mv -f /dev/null.new /dev/null`: it passes only as the whole command, only on Linux, and only while `/dev/null` is not the character device 1:3 (the hook reads the node with `lstat` and never opens it); it is logged with the class `dev-path-repair`. Beyond six levels of nesting a word that shows a path under `/dev` is refused, except a plain redirect to a harmless device one level beyond the limit; deeper, even `2>/dev/null` or a read of `/dev/urandom` is refused, which is a false alarm. A relative path is read from the directory of the session (the `cwd` field of the hook input) and from `cd`, `pushd` and `popd` along the command; a subshell `( )` leaves its `cd` behind and a group `{ }` does not, except that a group or a compound command (`if`, `while`, `until`, `for`, `case`) that follows a pipe operator, or that a pipe operator or `&` follows, is a subshell too; a `cd` in a pipeline (before or after a pipe operator), before `&` or inside `$( )`, backticks or `<( )` leaves the directory as it was; a `cd` after `||` or in the body of `then`, `else`, `elif` or `do` or in a branch of a `case` makes the directory unknown (it may not have run), and so does one after `&&` once the chain ends, unless the chain ends where it began; a group or a compound command that follows `&&` or `||`, or stands in such a body or branch, leaves the directory unknown when it closes if a `cd` in it changed it; a newline after `&&`, `||`, a pipe operator or the pattern of a `case` does not end the command, and while the directory in force is a protected one under `/dev`, neither does a newline after `then`, `else` or `do`, so a `cd` away on that line counts as one that may not run (a `cd` there that ends in a protected directory under `/dev` still counts as run, and a redirect with a relative path is not checked after a `cd` away); `env -C DIR` and `env --chdir=DIR` (also with a prefix of the long option) give their directory to the wrapped command only, the last one counting alone and read from the directory `env` started in; and a `cd` in a `bash -c` lasts to the end of the command, where the real shell goes back, which is a false alarm. Reading such a `cd` as one that may not run gives false alarms where the shell does run it: in `/dev`, a later command that replaces a file on a relative path is refused after `true &&` or `false ||` followed by the `cd` on a new line or inside `{ }`, and after a `cd` on a new line in a `then` or `else` that is reached (`if true; then`, `cd /tmp` and `rm x` on lines of their own). A `cd` that the guard cannot follow (a variable, a substitution, no operand, `cd -`, `~`, `popd`) makes a command that replaces a file on a literal relative path refused (`cd "$X"; rm foo`), and not a read, a redirect or an absolute path. The paths that a command changes are resolved by the file system before they are compared with `/dev`, links and `..` included, at most 256 per command (the rest is read as text). The last component is followed by the tools that follow a link (`truncate`, `chmod`, `chown`, `chgrp`, `touch`, a redirect, `tee`, `dd`, a plain `cp`, `sed -i --follow-symlinks`, `find -L` and `-H`; not with `-h` or `--no-dereference` for `touch`, `chown`, `chgrp` and `chmod`, where the last of `-h`, `--no-dereference` and `--dereference` counts) and entered when it is a link to a directory (`mv`, `cp`, `install`, `ln`, a trailing slash; not with `-T` or `--no-target-directory` for `mv`, `install`, `ln` and `cp --remove-destination`, nor with `ln -n` or `--no-dereference`, which replace the link); `rm`, `unlink`, `mv`, `install`, `ln -sf`, `sed -i` and `perl -i` on a link to a device act on the link, so they stay allowed (measured). An extraction with no `-C` or `-d` goes to the directory of the session. With the shell checks on, the file tools always reach the guard, because a relative path or a link can name `/dev`. In a measurement on 22957 Bash commands from three days of use, the guard refused 38 commands that its first version allows (1.7 in 1000), 4 of them only since it reads a `cd` after `&&`, in a pipeline or in the body of a condition or loop as above (0.17 in 1000). All 38 change nothing under `/dev`, and the most common cause is a `cd` that takes its target from a variable (alone in 31; the other 7 involve a `cd` inside an `&&` chain that had ended). The guard counts as certain a `cd` that is not the first command of the body of a condition or loop and a `cd` on the line after `elif`, and it reads a `cd` run by `env`, `nice`, `timeout` or `command time` as if it moved the shell. Not resolved: variables and command substitutions inside the path, `CDPATH`, a `cd` that fails (the old directory stays in force), a `cd` in a function body (read where the function is defined, not where it is called), a feeder without arguments that lists the directory of the session (`ls | xargs rm`), scripts read from a file, interpreters (`python -c ...`), unknown wrappers, and a script piped into a shell. The guard also does not read the shell itself: wildcards and brace lists in the `dev` part of a path (`rm /de?/null`, `rm /[d]ev/null`, `rm /{dev,tmp}/null`), ANSI-C escapes (`rm $'\x2fdev/null'`), a tilde path (`rm ~root/../dev/null`), a here-document for a login shell (`sudo -i <<'EOF'`, `sudo -s <<'EOF'`, `su <<'EOF'`), `coproc NAME { rm /dev/null; }`, `flock FILE COMMAND` and `runuser -u USER -- COMMAND` (only the `-c` forms of `flock` and `runuser` are read), and a filter between the feeder and `xargs` (`ls /dev | grep sd | xargs rm`), and `xargs -rI {}` (a replace string inside a cluster) pass. The options of `tar` that rename a member or move it (`--transform`, `--xform`, `-s` of `bsdtar` and `--one-top-level`) are not applied to the members, and neither is an `--exclude` pattern with a wildcard or one that names a directory above the member, nor any `--exclude` of `bsdtar` (it reads an option after the members as one more member), so such a member is still refused. An archive extracted into `/` or into a directory above `/dev` without naming its members (`tar -C / -xf a.tar`) and members given as wildcards or in a list file (`-T`) are not read; `bsdtar` reads every word after its first member as a member, so for it the options end at the first member and a `-C` after it is only a member name. The commands of `tar --rsh-command` and `--rmt-command` (remote archives) are not read. A path that a feeder takes as the value of one of its own options, other than the file tests of `find`, is taken for a fed path. Three more false alarms: `chown -R` and `chgrp -R` on a link to a device (without `-H` or `-L` they change the link, and the guard follows it), `cp -T` onto a link to a directory (the command fails anyway), and `--ref FILE` with an abbreviated option and the file in the next word of `chmod`, `chown` or `touch` (the file is read as one more path). The file tools reach the check only when a path field shows `/dev`, so other writes never load the module, and they add a `checks.jsonl` row only for a denial or for a failure of the check (class `dev-path-error`).

A text the tokenizer cannot read to its end (a nest past the limit, or an ambiguous arithmetic end, including in a nested shell text such as `bash -c` or `eval`) is refused whole by this check, with the label `nest too deep to inspect`, `ambiguous arithmetic end to inspect` or `ambiguous here-document delimiter to inspect` (the last for a delimiter with an ANSI-C escape it does not decode, for a delimiter with a backslash-newline, for an unquoted here-document whose backslash-newline bash joins into the closing line, and for a redirection operator that a backslash-newline splits, such as `<` newline `<` or `>` newline `|`; the label of these is the delimiter one, although the operator is not always a here-document), whatever the rest of the text holds. A `$'...'` inside `${...}`, `$((...))` or `$[...]` that sits in double quotes or in an unquoted here-document body (a `$[...]` anywhere), whose text holds a dollar, a back quote, a double quote or the character that closes or opens the construct, or whose `$'` is unclosed, is refused with the arithmetic label as well, because bash may read its apostrophe as data there and a substitution in the text would then run. A `$'` in plain text is not refused. A `<(` or `>(` in an unquoted `${...}` is refused with the arithmetic label too, because bash may run the substitution there and the tokenizer does not read it; in double quotes, in a here-document body and in an arithmetic expansion the same text is not refused. A backslash-newline between `$` and `(` or `{` is read as the substitution or expansion that bash makes of the joined text; between `$` and `[`, `$((`, `$'` or `$"` it is refused with the arithmetic label, because the tokenizer does not read those openers through a join. A denial is a PreToolUse `permissionDecision: "deny"` whose reason starts with `[SHELL CHECK]`. A warning is added to `additionalContext`, in front of whatever other context the hook emits for that call, and is never added to a denial.

- **Log**: `<state root>/state/shell-checks/checks.jsonl` has one row per Bash or PowerShell command (decision, checks run, length, `bash -n` time, session and tool-use ids, `cwd`, and `agent_id`, `agent_type` and `prompt_id` when the hook input has them (each id cut to 1000 characters), so a call made inside a subagent can be traced to it; the command text only for a denial, at most 300 characters, after masking secrets). `errors.jsonl` has one row for each tool result that shows a known shell error class (`unexpected-eof`, `heredoc-eof`, `enametoolong`, `python-invalid-escape`, `win-path-not-found`, `ps-missing-terminator`, `ps-dev-null`; for the first two a `cause` of `truncation`, `parser-bug` or `manual`), written by `post-tool-verifier.mjs` and `post-tool-use-failure.mjs` with the same ids. A file above 50 MB is renamed with a timestamp and the newest two such files are kept.
- **Measured on**: Claude Code 2.1.318 and Git for Windows 2.55.0 (`bash.exe` 5.3.15). The wrapper size and the cut point belong to those programs, so re-check them after updating either (`printf '%s' "$BASH_EXECUTION_STRING"` shows the wrapper).

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_SHELL_CHECKS` | (unset) | `1` enables the checks and the error log. Any other value leaves everything off. |
| `OMC_SHELL_CHECKS_LENGTH_LIMIT` | `7700` | Effective length from which `length` denies on Windows (1000-100000; other values use the default). |
| `OMC_SHELL_SYNTAX_TIMEOUT_MS` | `1000` | Time limit of the `bash -n` check in milliseconds (100-3000, so that a hung `bash` cannot use up the hook timeout; other values use the default). |
| `OMC_SHELL_CHECKS_LOG_DIR` | `<state root>/state/shell-checks` | Log directory override. |

#### Question Contract (`scripts/lib/ask-contract.mjs`)

Opt-in check of `AskUserQuestion` calls in `pre-tool-enforcer.mjs`. Set `OMC_ASK_CONTRACT=1` to enable. Without it the hook behaves as before.

A question that breaks the contract is denied with `[ASK CONTRACT] <code>: <hint>` and is not notified to the user. The content checks are `ASK_NO_QUESTIONS`, `ASK_EMPTY_QUESTION`, `ASK_EMPTY_OPTION`, `ASK_DUPLICATE_OPTION` (labels compared case-insensitively) and `ASK_PSEUDO_OTHER` (an option labelled Other, None of the above or similar, since the host adds its own Other row). While a deep-interview state of the same session is active and fresh (2 hours by `_meta.updatedAt`), the round checks also run: `DI_NO_THRESHOLD`, `DI_TOPOLOGY_INCOMPLETE` and `DI_BATCHED` (more than one question unless `frontier_mode` is `true`). A state that is missing, unreadable, stale or owned by another session skips the round checks only.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_ASK_CONTRACT` | (unset) | `1` enables the `AskUserQuestion` contract. Any other value leaves it off. |

#### Ultragoal Question Guard (`pre-tool-enforcer.mjs`, `post-tool-verifier.mjs`)

Opt-in guard for the main session during an active ultragoal run. Set `OMC_ULTRAGOAL_ASK_GUARD=1` to enable. Without it the hooks behave as before and write nothing.

While the session's ultragoal state is active (the same state the `/goal` guard reads, and not awaiting confirmation), an `AskUserQuestion` call is refused with `[ULTRAGOAL ASK GUARD]`. The text tells the model to decide and continue, or, when only the user can unblock it, to run `omc ultragoal record-user-blocker --goal-id <id> --evidence "<what you need>"` and then ask exactly one question, or end the turn with a `BLOCKED:` line. A subagent (hook input with `agent_id`) and a session other than the state's pass.

- **Recorded blocker.** `omc ultragoal record-user-blocker` appends a `goal_user_blocked` row to the plan's ledger (the goal status does not change; the evidence needs at least 20 characters). After it succeeds, `post-tool-verifier.mjs` writes `sessions/<id>/ultragoal-ask-guard.json` with a `pending` time. The next `AskUserQuestion` with exactly one question passes and removes the mark; a call with more questions is refused with `A recorded blocker admits exactly one question.` and the mark stays. A failed call leaves no mark, because PostToolUse does not fire for it.
- **Switch.** The refusals happen only with `OMC_JEV_STOP_PROGRESS=1`, the Stop release it is paired with. Without it the question passes and the refusal is written as a `would-deny` row to `ultragoal-ask-guard.jsonl` in the Jev log directory, so the switch can be tried first.
- **Counter.** With `OMC_JEV_DENIAL_COUNTER=1` the refusal goes through the denial counter under the guard name `ultragoal-ask`.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_ULTRAGOAL_ASK_GUARD` | (unset) | `1` enables the guard and the recorded-blocker mark. Any other value leaves it off. |

#### Tool Error Class in the Session Trace (`scripts/lib/tool-error-class.mjs`)

Set `OMC_TOOL_ERROR_TRACE=1` and `post-tool-use-failure.mjs` writes one `tool_error` event to the session replay file for each failed tool call, interrupts included. The event carries `tool`, `error_class` (`interrupted`, `user_rejected`, `permission_denied`, `timeout`, `not_found`, `invalid_input`, `exit_nonzero`, `mcp_error`, `other`), `error_excerpt` (the error text with secrets masked, one line, at most 200 characters) and, for a Bash or PowerShell error that a shell-checks class recognizes (`shell-checks.mjs`), `shell_class`. `trace_timeline` takes `filter: "errors"`, and `trace_summary` adds a Tool Errors section with the counts per class and per tool. Without the variable the hook writes nothing and the trace is unchanged.

#### Repeated Failure Series (`scripts/lib/jev-failure-signature.mjs`)

Opt-in steering for repeated tool failures in `post-tool-use-failure.mjs`. Set `OMC_JEV_FAILURE_SERIES=1` to enable. Without the variable the hook keeps its bare tool-name retry counter, its texts and its state format unchanged.

With the series enabled, each failure is keyed by `(tool, error signature)`. The signature is the first non-empty line of the error with volatile details masked (temp paths, UUIDs, datetimes, times of day, epoch milliseconds, long hex, remaining numbers), so line numbers and timestamps do not split one retry loop into many series. A first line `Exit code N` (how Claude Code reports a failed shell call) keeps its exit code and adds the next non-empty line, the output, to the signature. A shell call that fails with `Exit code N` is also keyed by a hash of its whole command (insignificant shell whitespace collapsed; quoted and escaped whitespace kept as written), so unrelated failing commands do not form one series, whatever prefix they share (`cd <dir> &&`, env assignments, `python -m`, `bash -c`). The signature reads only the first output line: a command that prints the same first line on every run (for example a test banner) still forms one series across its reruns. A mutating shell command (`rm`, `mv`, `sed -i`, `tee`, `git apply`) with a recognized target path keys the series by `(tool, path hash)` instead, so the same file caught in a circle by different commands is one series. Only hashes reach the state file, never error text or paths.

- **Nudge**: at the nudge repetition of a series the hook replaces its guidance once with a `[OMC FAILURE SERIES]` notice: inspect the failure, name the cause, change approach, and end the turn with a `BLOCKED: <reason, at least 20 characters>` line if two methods failed.
- **Final state**: at the final repetition the hook escalates once per series with a `[OMC FAILURE SERIES: FINAL]` notice; later repeats of the same series get the base text.
- **One attempt per model response**: failures of one series arriving within the package gap (2 s) count as a single attempt.
- **State**: the session state file gains `version: 2` plus `signature_hash`, `path_hash`, `error_key`, `package_key`, `package_ts`, `nudge_sent`, `end_sent`, and stays under a 4 KiB limit through progressive cuts of its string fields.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_JEV_FAILURE_SERIES` | (unset) | `1` enables the series detector, the nudge and the final state. Any other value leaves the hook unchanged. |
| `OMC_JEV_FAILURE_SERIES_NUDGE` | `3` | Series repetition that fires the nudge (positive integer; other values use the default). |
| `OMC_JEV_FAILURE_SERIES_FINAL` | `4` | Series repetition that fires the final state (positive integer; other values use the default). |

#### Plan Write Guard (`pre-tool-enforcer.mjs`)

Opt-in guard for the planner agent. With `OMC_PLANNER_WRITE_GUARD=1`, a `Write`, `Edit`, `MultiEdit` or `NotebookEdit` call made inside a subagent whose `agent_type` is in the guarded list is denied unless the target is a Markdown file under `<cwd>/.omc/plans/`. The tool input may name the target in `file_path`, `filePath`, `notebook_path`, `path` or `file` (the names the hooks of this plugin read), and the guard does not pick one: every field that holds non-blank text must pass the checks below, and a field that is empty or not text is left out. The hook input may spell its keys `tool_input` or `toolInput`, and `agent_type` or `agentType`; the guard reads both spellings (the fields of every object that is present, and the agent is guarded when either spelling is in the list). Calls without `agent_type` and calls whose `agent_type` is not in the list pass. The host also reports `agent_type` for some calls of the main session (value `claude`, without `agent_id`), so the main session is guarded only when its value is in the list. The path is normalized lexically first: a `..` that leaves the plans directory is denied. Then the path as written and the normalized path are each walked from the working directory the way the filesystem resolves them (a link is followed where it stands, so `..` after a link goes to the parent of the link target; a plans directory that does not exist yet is the real path of its existing part plus the missing names, so a link before it followed by `..` is denied too), and the last component is followed one link at a time. Every entry on the way, down to the file the last link finally leads to, must be inside the real plans directory and have the extension `.md`, and the entry that ends the chain must be a regular file (or must not exist yet, when no link was followed). So a symbolic link that leads outside, whether it comes before or after the plans directory in the path, a link to a file that is not Markdown (`.omc/plans/alias.md` pointing at `.omc/plans/state.json`), a link to a directory, a directory named like a Markdown file, and a chain of links that leaves the plans directory on the way are denied, and so is a path that cannot be resolved (a link that dangles or loops, a file used as a directory; fail-closed). Tool input the hook cannot read passes (fail-open), but a failure to resolve a real path is a denial. A call of a guarded tool with readable `tool_input` and at least one non-blank text path field adds one row (`decision`: `allow` or `deny`, `path`: the text that was denied, or the first text) to `plan-write-guard.jsonl`; a call without `agent_type` or with another `agent_type` adds one row with `decision` `allow` and a `reason` (`no agent_type` or `agent_type not guarded`). A call with unreadable input or without a non-blank text path field passes without a row. Without the variable, or with any value other than `1`, the hook behaves as before and writes no row.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_PLANNER_WRITE_GUARD` | (unset) | Only `1` enables the guard. Any other value leaves it off. |
| `OMC_PLANNER_WRITE_GUARD_TYPES` | `oh-my-claudecode:planner` | Comma-separated `agent_type` values that are guarded (exact match after trimming). An empty list falls back to the default. |
| `OMC_JEV_LOG_DIR` | `<state root>/state/jev` | Log directory of `plan-write-guard.jsonl`. |

The denial text names the plans directory and asks for a Markdown file there. The guard does not depend on the other pre-tool switches. With `OMC_JEV_DENIAL_COUNTER=1` the refusal also goes through the [denial counter](#denial-counter) under the guard name `plan-write-guard`.

Limits, all by design. The plans directory is always `<cwd>/.omc/plans/`. The planner agent definition asks for drafts under `.omc/drafts/`, and a plan under a centralized state directory (`OMC_STATE_DIR`) is also written elsewhere; both are denied while the guard is on. When the working directory is a subdirectory of the project, a plan written to the project root's `.omc/plans/` is denied. The guard covers only the four write tools: the planner can still write any file through a `Bash` command, and `agents/planner.md` does not disallow `Bash`. The extension match is exact and case-sensitive (`x.MD` is denied, also as the target of a link). Hard links are not detected, and a change of the filesystem between the check and the write is not covered. `agent_type` must match the list exactly; a user-defined agent has no `oh-my-claudecode:` prefix, so it is guarded only when its exact name is in `OMC_PLANNER_WRITE_GUARD_TYPES`.

#### Role Bash Guard (`pre-tool-enforcer.mjs`)

Opt-in guard for the agents that must not change files. With `OMC_ROLE_BASH_GUARD=shadow` the guard only writes rows to `role-bash-guard.jsonl`; with `deny` it refuses the call. A role is guarded when its `agent_type` is in the role map. The default map gives the `readonly` profile to `analyst`, `architect`, `code-reviewer`, `critic`, `document-specialist`, `explore` and `security-reviewer`, and the `verify` profile to `verifier` and `scientist` (all with the `oh-my-claudecode:` prefix).

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_ROLE_BASH_GUARD` | `off` | `off` (default, and any value other than the two below), `shadow` (one row per judged call, decision `would-deny` for a refusal) or `deny` (refuses the call). |
| `OMC_ROLE_BASH_GUARD_ROLES` | the default map | Comma-separated `agent_type=profile` entries (`readonly` or `verify`). When set, it replaces the default map; an entry with another profile name is skipped. |
| `OMC_JEV_LOG_DIR` | `<state root>/state/jev` | Log directory of `role-bash-guard.jsonl`. |

The `readonly` profile refuses a Bash, Monitor or PowerShell call unless every simple command of the text is on the read-only list (grep, rg, ls, cat, find without its writing options, git with the read-only subcommands, and similar), with no assignment before the command and only the redirections `2>&1`, `2>/dev/null`, `>/dev/null` and `&>/dev/null`. It refuses PowerShell as a whole, and also `NotebookEdit`, `MultiEdit`, `ast_grep_replace` with `dryRun: false`, `oc_path` with `action: set` unless `dryRun: true`, the binary tools that change a Ghidra project or run code (`binary_edit`, `binary_script`), `lsp_replace_symbol`, and `lsp_rename` with `apply: true`. `python_repl` stays allowed: the bridge refuses `open()` for writing without `OMC_SECURITY=strict` or `OMC_PYTHON_SANDBOX`, and the test `src/tools/python-repl/__tests__/python-sandbox.test.ts` keeps that assumption in the repository.

The `verify` profile is weaker by design: it lets test runners, builds and scripts run. It refuses the commands that write, move, delete or change permissions (`rm`, `mv`, `cp`, `dd`, `truncate`, `chmod`, `chown`, `ln`), `tee` and redirections that write outside `/tmp/`, `.omc/` and `/dev/null`, `sed -i` and `perl -i`, `find` with its writing options, and git subcommands outside the read-only list. It reads the text of `sh -c`, `bash -c`, `zsh -c` and `eval` again, up to three levels deep. It is not a sandbox: a file written under `/tmp/` can be run later, a variable such as `BASH_ENV` or `NODE_OPTIONS` changes how a runner starts, and the commands it lets through (python, node and the test runners) can write any file. PowerShell is refused in this profile too, because its text is not read.

A refused call gets a `[ROLE BASH]` message that names the role, the profile and the reason. A call that the guard cannot read (a syntax error, a substitution, a control construct, a here-document outside python or node) is refused in `deny` mode. A `$'...'` word whose escapes do not decode is one of these texts: a control escape (`\t`, `\n`, `\e` or a `\xHH` below `\x20`), a NUL, a byte above `\x7f`, `\u`, `\c` or an unknown escape. Bash reads `\t` and `\n` exactly, but the guard refuses them fail-closed in both profiles: `git log --format=$'%h\t%s'` is refused by readonly, and `printf $'%s\n' x | tee /tmp/out` or `FOO=$'a\nb' npm test` by verify. An unexpected error in the guard passes the call and writes an `error` row. A call without a listed `agent_type` (the main session) passes without a row. With `OMC_JEV_DENIAL_COUNTER=1` the refusal also goes through the [denial counter](#denial-counter) under the guard name `role-bash-guard`.

#### Bash Intercept (`pre-tool-enforcer.mjs`)

Opt-in rules for `Bash` calls, default off. `OMC_BASH_INTERCEPT` is a comma-separated list of rule names; an empty or unset value turns the intercept off, and an unknown name is ignored.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_BASH_INTERCEPT` | unset (off) | `cat`, `sed`, `tail`, `tail-strip`, `head`, `search`. The suggested starting set is `cat,sed,tail`. |
| `OMC_JEV_LOG_DIR` | `<state root>/state/jev` | Log directory of `bash-intercept.jsonl`. |
| `OMC_RTK` | unset (off) | Set to `1` to rewrite a `Bash` command through rtk (`rtk rewrite`), so the output the model reads is shorter. Needs rtk 0.25.0 or newer on `PATH`. **Not safe with ask rules on an older rtk:** an rtk that does not read `RTK_REWRITE_HOST` (rtk-ai/rtk#4646, still open) rewrites a command past the user's `ask` rule, so an `allow` rule for `rtk` lets it run without the prompt. Off in auto permission mode, on the Codex path, and for a command that carries a secret placeholder. `RTK_DISABLED` set to any value turns it off. Every rtk call runs with `RTK_REWRITE_HOST=claude`; an rtk release that reads it leaves a command that an ask rule decides unrewritten. |

Both kinds of rule read the same words as the role bash guard (`splitSimpleCommands`). A `$'...'` word is matched on its decoded value, so `$'\x63at' f.txt` is a `cat` read. A text with a `$'...'` word that does not decode is left alone, as any text the splitter cannot read is (see the role bash guard for the escapes); `producer $'x\ty' | tail -5` is not rewritten.
The sandbox guard (always on for the `sandbox_run` and `sandbox_batch` tools, which exist only with `OMC_ENABLE_TOOLS=sandbox`) refuses a python or node program that imports a module on its deny list (`subprocess`, `socket`, `ctypes`, `pty`, `multiprocessing`, `shutil`, `posix` for python; `child_process`, `cluster`, `worker_threads`, `net`, `dgram`, `tls` for node), and a python program that calls a process-starting function of `os` (`os.system`, `os.popen`, `os.spawn*`, `os.exec*`, `os.fork`, or the same names imported from `os`). Statements after a `;` and lines ending in CRLF are read too. The check reads the program text only, so it is a best-effort check and not a sandbox boundary. A bash run is judged by the Bash intercept rules above and by the role profile of the calling agent, as the same command would be. A python or node run is refused for a calling agent with a role profile (`OMC_ROLE_BASH_GUARD=deny`), because the profile cannot read a program in those languages. Each refusal writes one row with point `sandbox-guard` to the guard log.

Refusing rules stop the call with a reason that names the tool to use instead:

- `cat`: `cat FILE`, `head -N FILE`, `head -n N FILE`, `tail -N FILE` and `tail -n N FILE` as the whole command, with no redirection. The reason says `Use the Read tool`. Paths under `/dev/` and `/proc/` pass.
- `sed`: `sed -i`, `sed --in-place`, `perl -i`, in any segment of the command, also through `xargs` and the wrappers that `devUnwrap` reads. The reason says `Use the Edit tool`.
- `search`: `grep -r` (and `-R`, `--recursive`) and `rg` as the whole command, and `find` with `-name` or `-iname` and no action (`-exec`, `-delete`, `-ok` and the file-writing `-fprint` forms). The reason says `Use the Grep tool` or `Use the Glob tool`. Not in the suggested starting set: the Grep and Glob tools are not available by default on macOS, Linux and WSL, and the hook does not see the session's tool list. Enable it only where the session has both tools.

Rewriting rules change the command text through `updatedInput` and add one note to `additionalContext`. Only the prefix or the last segment changes; the other fields of `tool_input` stay as they are, and the shell checks and the git guardrails read the original command.

- `tail`: a pipeline of exactly two segments whose last segment is `tail`, `tail -N` or `tail -n N` gets `set -o pipefail; ` in front. The exit code of the producer then shows in the result, which is what a test run needs. The note says so.
- `tail-strip`: a pipeline of two or more segments whose last segment is `tail`, `tail -N` or `tail -n N` with a count under 100 loses that segment. Counts of 100 and more are a request for a large end of the output and stay. The note says `Trailing "| tail" removed`.
- `head`: the same for a last segment `head`, `head -N` or `head -n N` with a count of 50 or more. It stays when a producer ends on a signal when `head` closes the pipe (`yes`, `tail`, `journalctl`, `cat`, `find`, `kubectl` and similar) or when an earlier segment has `-f`, `-F`, `--follow`, `-w` or `--watch`.

`tail` and `tail-strip` exclude each other: with both listed, `tail` is active and one warning row goes to `bash-intercept.jsonl` for each Bash call.

The rewrites are not made for a multi-line command, a command with `pipefail` already in it, a command that the splitter cannot read (substitutions, control constructs), a `Monitor` call (`updatedInput` does not apply there), or `permission_mode` `auto` (an input changed without a decision may be rejected there). Codex is skipped entirely: it has no Read or Edit tool. A refusal of an earlier guard (the role guard, the ultragoal and goal guards, the shell checks) leaves no rewrite and no note behind.

Risk of the `tail` rewrite: after `pipefail` a command whose producer fails returns as a failed result. Claude Code keeps only the start and the end of a failed result, up to 10 000 characters. A script that relies on the exit code 0 of a pipeline despite a failing producer will see the failure. This is the intended signal.

The `readonly` role summary (`[ROLE BASH]` message) leaves out the commands that the active `cat` or `search` rule refuses: `cat`, `head` and `tail` with `cat`, and `grep`, `rg` and `find` with `search`.

#### Content Rules (`OMC_CONTENT_RULES`)

Opt-in rule files that match the text of a tool call, a tool response or the final assistant message. Default off: `OMC_CONTENT_RULES=1` turns them on. The hooks read the rules from `dist/hooks/rules-injector`, so a build is needed; without `dist/` there are no content rules and one `dist-missing` row per agent and session.

Where the rules are: `.omc/rules/` in the project, `~/.omc/rules/`, `.github/instructions` and `.cursor/rules`. A rule file has a `condition`. A file in `.claude/rules`, or in the rules directory of `CLAUDE_CONFIG_DIR` (`~/.claude/rules` by default), with a `condition` is skipped (the host loads those directories itself; the row says `host-loaded-dir`). Project `.omc/rules/` is ignored by git in repositories that ignore `.omc/`: put a rule that the team must share in `.github/instructions` or `.cursor/rules`.

```markdown
---
condition: 'git\s+push\s+.*--force'
action: deny
on: tool-input
tools: [Bash]
---
Never force push. Ask the user first.
```

Fields:

- `condition`: a regular expression, matched case-insensitively (`conditionFlags` sets the flags: letters `i`, `m`, `s`; default `i`), or a list of `- pattern` lines (any one matches). A value without quotes or in single quotes is taken literally; in double quotes `\\` is a backslash and `\"` a quote. A pattern is never split on commas. An unquoted value that starts with `[` or `{`, or is a block scalar indicator (`|`, `>`), is not a pattern: the rule is skipped (row `invalid-field`), so such a pattern must be quoted.
- `on`: `tool-input` (default; the text is every string value of the tool input, nested ones too, such as the `edits` of `MultiEdit` and the `new_source` of `NotebookEdit`, one per line; the JSON of the input when it has no string value), `tool-output` (the tool response, PostToolUse: the `stdout`, `stderr` and `result` fields of an object response, each matched on its own, or the text blocks of a list; key names and flags are not text) or `final-text` (the last assistant message, Stop and SubagentStop).
- `tools`: tool names the rule applies to (default: all).
- `globs`, `paths` or the Copilot `applyTo`: optional; they filter only a call that names a `file_path`, which must match one of them. A call without a `file_path` (Bash, final-text) is not filtered by them, so such a rule applies to it unless `tools` or `on` leave it out. An empty value is no filter. Use `tools` to scope a rule to a tool.
- `action`: `deny` refuses the call with `[RULE <path>] <text>` as the reason (`on: tool-input` only); `remind` (default) adds the text to the context of the call and lets it pass.
- `repeat`: `once` (default) adds a remind text once per session and agent; `always` adds it on every match.

A rule with `on: final-text` blocks the stop with its text, once per session; a turn gets one block with the texts of all matching rules. A stop is never blocked when `stop_hook_active` is set, on a context-limit stop, on a user abort or on an authentication error. A SubagentStop content block is decided before the subagent tracker records the stop: the agent stays running and its completion gate is not counted for that stop.

The Stop content block runs inside `context-guard-stop.mjs`: `OMC_SKIP_HOOKS=context-guard-stop` switches off that block only, and it runs only when the context check lets the stop continue. The SubagentStop block runs in `subagent-tracker.mjs`: `OMC_SKIP_HOOKS=subagent-stop` or `OMC_SKIP_HOOKS=subagent-tracker` switches it off, and so does `DISABLE_OMC=1`. When the verdict gate (`OMC_VERDICT_GATE=1`) blocks the same stop, the content block is not decided, so its rule is not used up unseen.

Limits: the text is cut to 65 536 characters before matching. Each condition may take 100 ms on its own, and all conditions of one call together 500 ms. A condition that runs past its own 100 ms disables its rule for the rest of the agent's session (row `timeout`). A condition cut short by the 500 ms of the call, or a rule not reached before it ran out, is not disabled: the rule is skipped for that call (row `call-budget`). When the text is cut, a rule that does not match the cut text is skipped too (row `text-truncated`). A deny rule that is skipped refuses the call, with a reason that says the rule could not check it (fail closed); a long input to a deny rule is therefore refused, not passed.

The state of the disabled and the fired rules is kept per agent and per session (`content-rules-<agent>.json`), so a timeout disables the rule for that agent only, and each agent logs its own `dist-missing` row once. A rule is identified by its file and its metadata and body, so two files with the same body do not share state.

`safe-regex` refuses a pattern that can take exponential time when the rule loads (row `unsafe-condition`). It is found from the plugin root: without the `safe-regex` package there (for example a plugin install without `node_modules`) only the time limit applies. A pattern that does not compile is skipped (row `invalid-condition`); an unknown value of a field skips the rule (row `invalid-field`). A rule text is cut to 2 000 bytes, and the remind texts of one call to 4 000 bytes.

With `OMC_CONTENT_RULES=1` a rule with `condition` is never a path rule: the path injector does not inject it. With the switch off such a file is a path rule, with its globs and `alwaysApply`, as before the content rules.

The rules are found from the working directory up to the git root (outside git, up to the nearest project marker), and in the user rule directories. A project rule's globs are relative to the directory that holds its rule folder, so a rule in the repository root matches the same files from a sub-package session.

The log `content-rules.jsonl` (in `OMC_JEV_LOG_DIR`, or the `jev` state directory) holds the rule path, the reason and the session: no rule text, no matched text. Reasons: `host-loaded-dir`, `invalid-field`, `invalid-condition`, `unsafe-condition`, `unreadable`, `timeout`, `call-budget`, `text-truncated` and `dist-missing`.

#### Session Guard (`pre-tool-enforcer.mjs`, `session-guard-cli.mjs`)

Opt-in guard for one Claude Code session, set with the `guard` skill (`/oh-my-claudecode:guard`), which runs `scripts/session-guard-cli.mjs`. With `OMC_SESSION_GUARD=1` and a state for the session, the hook applies two rules:

- Freeze. A `Write`, `Edit`, `MultiEdit` or `NotebookEdit` call whose target the kernel does not reach inside the frozen directory is denied. Links are followed the way the kernel follows them, and a path that cannot be resolved is denied. The reason names the frozen directory.
- Careful mode. A `Bash` call that runs a destructive command gets `ask`, and the user decides. The commands: `rm` with a recursive flag; `git push` with `--force`, `--force-with-lease` or a short option cluster that holds `f` (`-f`, `-uf`); `git reset --hard`; `git clean` with `-f`; and SQL `DROP TABLE|DATABASE|SCHEMA`, `TRUNCATE` or `DELETE FROM` without `WHERE` in the same statement (statements are split at `;`), in the arguments or here-document of `psql`, `mysql`, `mariadb` or `sqlite3`. The same commands are checked inside a `sh -c` or `bash -c` text and inside a command substitution, and after the reserved words that lead a command (`do`, `then`, `else`, `{`, `!`, and the others of the shell's list), so a loop or a conditional does not hide them. A command the tokenizer cannot read, or whose name holds an expansion (`$RM -rf x`), gets `ask` too. Other Bash text, such as `echo "rm -rf x"`, is not a command.

The state is `<state dir>/guard/<session id>.json` with `careful`, `freeze` and `since`, where the state dir is `<OMC_STATE_DIR or ~/.omc>/state`: the same folder whatever the working directory, so a `cd` into another repository keeps the state. The session id is `CLAUDE_CODE_SESSION_ID`, the `session_id` of the hook input. A call of another session, or a session without a state, is not judged.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_SESSION_GUARD` | (unset) | Only `1` enables the guard. Any other value leaves it off. It is read from the environment that starts Claude Code, so it is set before the session starts. |

The CLI (`scripts/session-guard-cli.mjs`, run as `node scripts/session-guard-cli.mjs <command>`): `guard <dir>` turns on careful mode and freezes `<dir>` (a bare `<dir>` is the same); `careful`; `freeze <dir>`; `unfreeze` (lifts the freeze, keeps careful mode); `off`; `status`. It prints the resolved directory. When `OMC_SESSION_GUARD` is not `1` in its environment, it prints a `WARNING:` line, because the hook enforces nothing then. Without `CLAUDE_CODE_SESSION_ID`, or with a missing directory, it exits 2 and leaves the state as it was.

Probe: whether the `ask` reaches the user under `bypassPermissions` and in a background subagent. Not run yet; it needs a logged-in Claude Code session. `scripts/session-guard-probe.sh` starts that session. Until the outcome is recorded, `ask` is the variant in both places. If the probe shows no prompt in a background subagent, the variant changes to `deny` there.

Limits, by design. The guard protects against mistakes, not against the model: a model that runs the CLI can call `off` itself. The careful `ask` comes after the other PreToolUse guards of this hook that can refuse a call (planner, role Bash, content rules, shell checks), so their deny wins; a call they allow gets the `ask`. The freeze covers the four write tools only: a `Bash` command can still write outside the directory. Not read by the careful mode: SQL that reaches a client through a pipe or a file (`echo 'DROP TABLE t' | psql`, `psql -f x.sql`, `psql < x.sql`), a command run by `eval`, and a command run by `find -exec` or `find -delete`. A statement that reaches `psql` through a heredoc is read; one that comes from another command's output is not.

#### Generated File Guard (`pre-tool-enforcer.mjs`)

Opt-in guard against editing generated files by hand. With `OMC_GENERATED_FILE_GUARD=1`, a `Write`, `Edit`, `MultiEdit` or `NotebookEdit` call is denied when its target is a generated file. The target is the first non-blank path field of the call (`file_path`, `filePath`, `notebook_path`, `path` or `file`), resolved against the call's `cwd`. A file is generated when its name matches a known generator output (for example `*.pb.go`, `*_pb2.py`, `*.g.dart`, `zz_generated*.go`), or when a comment in its leading header carries a generator marker such as `DO NOT EDIT`, `@generated` or `auto-generated`. The header is the comment lines before the first code line, within the first 1024 bytes and 40 lines; a shebang line does not end it. A marker on a later line, or after code, does not count. A file that is missing or cannot be read is not refused.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_GENERATED_FILE_GUARD` | (unset) | Only `1` enables the guard. Any other value leaves it off. |

The denial text names the file and the marker that matched, and asks for the change in the generator's source. The guard does not depend on the other pre-tool switches. With `OMC_JEV_DENIAL_COUNTER=1` the refusal also goes through the [denial counter](#denial-counter) under the guard name `generated-file`.

Limits, by design. The guard covers only the four write tools: a write through a `Bash` command (for example `sed -i` or a redirect) is not checked.

#### Plan Phase Write Guard (`pre-tool-enforcer.mjs`)

Opt-in guard for the main session while it plans. With `OMC_PLAN_PHASE_WRITE_GUARD=1`, a `Write`, `Edit`, `MultiEdit` or `NotebookEdit` call without an `agent_type` is denied while a `ralplan` state, or a `deep-interview` state in its `deep-interview` phase, is live for the session. A state is live when it is `active`, the newest of its `last_checked_at`, `updated_at` and `started_at` is at most 2 hours old, and it is not awaiting confirmation. The guard stays silent while a live state of any other mode in the mode-state list, or of `autoresearch`, runs in the same session.

While the guard applies, the call may write only inside these roots: the OMC state root (`OMC_STATE_DIR`, or `<project>/.omc`), the plan directories (`<cwd>/.omc/plans/`, the `plansDirectory` setting when it is set, and the shared `~/.claude/plans`; any file type), and the `memory` directory of each existing project entry under the Claude config directory. Links are followed the way the kernel follows them, and both the raw and the normalized path must end inside a root. Subagent calls are not checked here; the planner guard above covers the planner.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_PLAN_PHASE_WRITE_GUARD` | (unset) | Only `1` enables the guard. Any other value leaves it off. |

The denial text names the active mode, the plans directory, and the `/oh-my-claudecode:cancel` command that ends planning. Each own denial adds one row with `point` `plan-phase-write-guard` to `plan-write-guard.jsonl` (`OMC_JEV_LOG_DIR`, or `<state root>/state/jev`). With `OMC_JEV_DENIAL_COUNTER=1` the refusal also goes through the [denial counter](#denial-counter) under the guard name `plan-phase-write-guard`.

Limits: the guard checks only the four write tools, so a `Bash` command can still write. A memory directory of a project that has no entry under `projects/` yet is not in the roots.

#### TDD Guard (`pre-tool-enforcer.mjs`, `post-tool-verifier.mjs`, `post-tool-use-failure.mjs`)

Opt-in guard for test-first work (`scripts/lib/tdd-guard.mjs`). A write to a source file is refused until the session shows the test step that comes first. Source files are the common source extensions (`.ts`, `.js`, `.py`, `.go`, `.rs`, and so on); test files (a `.test.` or `.spec.` name, or a `test`, `tests`, `__tests__`, `spec`, `e2e`, `__mocks__` or `fixtures` directory), configuration files (`*.config.*`), declaration files (`*.d.ts`), Markdown and files under `.omc/` are never refused. A file outside the project directory is not refused. The project's rules file replaces these lists field by field (see Rules below).

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_TDD_GUARD` | (unset) | `1` (order) and `strict` apply only after the session invoked the `tdd` skill through a model Skill-tool call. A skill started with a slash command is not that call and does not arm them; use `always` or `always-strict` for that case. `always` (order) and `always-strict` apply from the start of the session. Any other value leaves the guard off. |
| `OMC_TDD_GUARD_MODEL` | (unset) | Only `1` turns on the model check after the rule check. It runs only after the `tdd` skill was invoked. |
| `OMC_TDD_GUARD_CLAUDE_BIN` | `claude` on `PATH` | The claude executable of the model check. Set by the test suite to a stub; use it to point the check at another binary. |
| `OMC_TDD_GUARD_HARDEN` | (unset) | Only `1` refuses writes to the guard state and to the guard's rules, by a write tool or by a Bash command the scanner can read (see Hardening). Needs the guard on: a mode in `OMC_TDD_GUARD` or `OMC_TDD_GUARD_MODEL=1`. Reads stay allowed. |

Order mode (`1`, `always`): a source write passes only when a test file was edited after the last green test run. With no green run on record, a test edit alone is enough; with neither a test edit nor a green run, the write is refused and the refusal says no test file was edited yet.

Strict mode (`strict`, `always-strict`): a source write passes when a red test run is newer than the last test edit and the last green run. The refusal says to run the test and watch it fail, and to run it without a pipe.

A test run is one test command with no shell operator: a pipe, `||`, `;`, `&` or a subshell records nothing. A leading `cd <dir> &&` is allowed. The accepted forms are `npm test`, `npm run test[:x]`, `pnpm`/`yarn`/`bun` `test` or `run test[:x]`, `npx`/`bunx` or `pnpm exec` with a runner (`vitest`, `jest`), `vitest`, `jest`, `pytest`, `python -m pytest`, `uv run pytest`, `go test`, `cargo test`, `make test`, `mvn test`, `./gradlew test`, `dotnet test`, `deno test`, `node --test`, `phpunit`, `rspec`. A failed run records red when the event is `PostToolUseFailure`, or when the output carries Claude Code's `Error: Exit code N` line (a text such as `exit code: 1` inside a passing run does not count). Other test runners are not recognized: their runs record nothing. A run without a failure marker records green. The test edits are the successful `Write`, `Edit`, `MultiEdit` and `NotebookEdit` calls to test files, the same tools that the guard refuses. The guard records the skill arming, the test edits and the runs per session in `tdd-guard.json`; a refused write is counted by the denial counter under the guard name `tdd-guard`.

The model check (`OMC_TDD_GUARD_MODEL=1`) asks one claude call, with no tools and no user or project settings, whether the change implements more than the failing test requires, implements behaviour without a failing test, or adds more than one new test at once. It has a time limit of 20 seconds. Any failure, timeout or unclear answer lets the write through, and a failure prints one `[tdd-guard] model check skipped` line on stderr. The child gets no provider credentials (`ANTHROPIC_*`, API keys and OAuth tokens are removed), so the check needs a claude login in its home directory; with an API key or token alone every call fails and the check never refuses a write.

Bash writes: a Bash command is judged by the paths its write targets name, in the same order as the guard reads them: redirects (`>`, `>>`, `>|`, `&>`, `2>`, here-documents), `tee`, `dd of=`, `cp`, `install`, `ln`, `rsync`, `mv`, `sed -i`, `perl -i`, the operands of `rm`, `unlink`, `rmdir`, `truncate`, `shred`, `mknod` and `mkfifo`, `find -delete` and `find -exec`, `tar` and `unzip` extraction, and the nested shells (`bash -c`, `sh -c`, `eval`, `ssh`, here-documents, `find -exec`) to a depth of 6. A target under a source file pattern is refused like an Edit. A metadata-only command (`chmod`, `chown`, `chgrp`, `chattr`, `setfacl`, `setfattr`, `touch`) changes no content and is not judged, so `chmod +x src/run.py` passes. A Bash command that writes a test file (a redirect or `tee` into a `testPaths` file) records a test edit, as a Write does; the test run in the same command is recorded too. A failed Bash command (the `PostToolUseFailure` event) records the test edit the same way, and a failed test run records red.

Known passes of the Bash judge (the scanner names no source file, or names a directory): a `cp`, `mv`, `install`, `ln` or `rsync` into a directory, a `find -exec` or `find -delete` (the start directory is named), a `tar` or `unzip` member (the directory it extracts into is named), a path through `~` or a variable, a relative path after a `cd` to a variable, and the text of an interpreter (`python3 -c`, `node -e`). A text the scanner cannot read to its end passes. The Bash judge reads a relative path only from an absolute POSIX working directory: on Windows the Bash writes are not judged. This is a guard against mistakes, not against the model.

Rules (`<rules root>/tdd-guard/rules.json`): inside a git repository or a workspace the rules root is the state root of the project (the `.omc` of the git root, or the root of `OMC_STATE_DIR` and of a workspace marker, as for the other state files), whatever the directory of the hook call. Outside both, the rules root is the `.omc` of the directory the hook runs in, so two directories outside git never share a rules file, and the home state root is never read for rules. A `cd` into a subdirectory outside git changes the rules the guard reads (the `.omc` of that subdirectory, or the defaults when it has none); the hardening refuses a write to any `.omc/tdd-guard` path, whatever the directory of the call (see Hardening). A JSON object with the lists `testPaths` (test files), `sourceExt` (source extensions) and `ignore` (never guarded). A field that the file has replaces the default field of the same name. The paths are globs over the path relative to the directory the hook call runs in (the `cwd` of the call, as the write is named there); `*` is one segment and `**` any number of segments. The file is read by every decision. A file that is not valid JSON, is not an object, has an unknown field or a field that is not a list of strings gives the defaults, and each decision writes one row to `tdd-guard.jsonl` in the JEV log directory (`OMC_JEV_LOG_DIR`, else the state directory's `jev`).

Model rules (`<rules root>/tdd-guard/instructions.md`, the same root as the rules): when the file exists and is not empty, its text replaces the three rules of the model check (the implementation beyond the test, the behaviour without a failing test, and more than one new test). The answer format stays as it is.

`omc tdd-guard init` writes `rules.json` and `instructions.md` with the defaults under `<rules root>/tdd-guard` of the project (the directory it runs in, resolved the same way). A file that exists is kept, so the command can run again without changing anything.

Hardening (`OMC_TDD_GUARD_HARDEN=1`, needs the guard on): a write to the guard state is refused with the text `tdd-guard state and rules are changed by hooks and by omc tdd-guard only`, by the Write, Edit, MultiEdit and NotebookEdit tools and by a Bash command whose scanned write target is one of these paths: everything under `<state root>/tdd-guard` (the rules and the instructions); every `tdd-guard*.json` under `<state root>/state` (the session file of every session and the legacy file, also before the first hook event of a session); and the directories `<state root>/state/sessions` and `<state root>/state/sessions/<id>`. The same paths are refused for a metadata change (`chmod`, `chown`, `chgrp`, `chattr`, `setfacl`, `setfattr`, `touch`): the mode or the owner of a guard file is a change of the guard too. Also refused: any `.omc/tdd-guard` path of any project, the state root and every `.omc` directory itself, and a glob that could name one of them (`rm -rf .omc/tdd-g*`, `rm -rf *` at the project root). A remove or move (`rm`, `unlink`, `rmdir`, `shred`, `mv`) or a `find -delete` of one of these paths, or of a directory above them (the project directory above the state root), is refused the same way. A copy, an extraction (`cp`, `install`, `ln`, `rsync`, `tar`, `unzip`) or a `find -exec` into a directory above the guard files is not refused: the scanner names the directory, not the names written there, so `cp x .` and `tar xf a.tar` in the project root pass. Reads stay allowed, so the model can see the rule.

The hardening stops mistakes, not a determined command. It does not see: a Bash target it cannot name (a path through `~`, a variable or an unresolved `cd`), a command run by an interpreter (`python3 -c`, `node -e`), a script in a file, a guard file that a copy or an archive brings into a directory above the guard files (`cp -r ../backup/.omc .`, `tar xf a.tar`: only the directory is named), a file below the start directory of a `find -exec`, or a tool other than the four write tools and Bash (MCP or PowerShell file tools).

#### Public Boundary (`OMC_PUBLIC_BOUNDARY`)

An opt-in guard against private text leaving the machine. It is off unless `OMC_PUBLIC_BOUNDARY=1`. The same check runs as the command `omc public-check` (see below).

What it checks before a write that sends text out:

- `gh issue`, `gh pr`, `gh release` and `gh gist` writes (`create`, `edit`, `comment`, `review`, `close`, `merge`, `reopen`): the values of `--body`, `--title`, `--notes`, `--comment` and `--desc`, in the long form, with `=`, or attached to a short flag (`-b=x`, `-bx`); the file of `--body-file` and `--notes-file`; and the files of `gh gist create`. A leading `~/` in a file path is the home directory. Each file is read up to 256 KiB. The name given with `gh gist create -f` is not read as a file.
- A `gh` write is found behind environment assignments (`GH_TOKEN=x gh ...`), the wrappers `env`, `command`, `exec`, `nohup`, `nice`, `time` and `sudo`, and an absolute path to `gh`. The PowerShell tool is checked the same way. Not checked: `bash -c "..."` and `xargs` (the text they pass to `gh` is not read).
- `git push`: the added lines of each commit in `@{push}..HEAD` and the commit messages, when the remote matches `publicBoundary.publicRemotes`. The git calls are bounded by 2000 ms and read up to 64 MiB of output. A push whose commits cannot be read in time, or whose output is larger than that, is refused, since its text cannot be checked. Not checked: a push with no upstream (a first push of a branch, which has no `@{push}`); a refspec that names another branch than the checked `HEAD`; and the subcommands other than `push` (`git stash push` is not a push). `git commit -m` is not checked: a local commit does not leave the machine, and `git push` checks its message.
- GitHub MCP writes: every GitHub MCP tool (`mcp__<server>__<tool>` where the server name holds `github`) whose tool name does not start with `get`, `list`, `search`, `read`, `view`, `fetch` or `download`. Every string value of its input is checked, at any depth (a `files` array included).

The categories, all from the text owner `scripts/lib/public-safe-text.mjs`:

| Category | What it recognizes |
|----------|--------------------|
| `credential` | A credential label (`Bearer`, `token`, `password`, `secret`) with a value, an `Authorization` header or assignment, a `Basic` value, a provider token shape (a `gh_`, `sk-`, `AKIA` prefix and similar), URL userinfo, a `PRIVATE KEY` block. |
| `local_path` | An absolute path under `/Users`, `/home`, `/private`, `/tmp`, `/var`, `/etc` and similar roots, a Windows drive path or a UNC share. A `/Users/` segment inside a repository path (`src/models/Users/x.ts`) is not one. A home-relative `~/` path and a `path:` locator are not recognized by default. Lines of one diff hunk are checked together, and lines of different hunks are not joined. |
| `org_marker` | A configured expression from `publicBoundary.orgMarkers`. None by default. |
| `remote_location` | An `https://` or `file://` address. Recognized by the owner, not part of the public-boundary policy. |
| `credential_word` | A bare `Bearer`, `password` or `secret` word. Recognized by the owner, not part of the public-boundary policy. |

The policy rejects the first three categories (`credential`, `local_path`, `org_marker`). A plain URL and a bare credential word are not private here, so a documentation link is not denied.

The denial reason names the category and the line, for example `[PUBLIC BOUNDARY] pushed diff of notes.md holds local_path at line 3`. It never contains the matched text.

Configuration (`.omc-config.json` in the Claude config directory, section `publicBoundary`):

| Key | Default | Meaning |
|-----|---------|---------|
| `orgMarkers` | `[]` | Regular expressions that mark organization-internal text. |
| `allowPrivateDocUrls` | `[]` | Regular expressions of documentation URLs that are not private: a matching `http(s)` URL is not read by any rule. |
| `publicRemotes` | `[]` | Address patterns (`*` matches any run of characters) of remotes that the `git push` check covers. An empty list covers every remote. |

An invalid section (a key that is not a list of strings, or an expression that does not compile) makes every checked write deny with a reason that says so. `omc public-check` exits with code 2 instead.

`omc public-check` reads the same rules without a write:

- `omc public-check` (default `--tracked`): the tracked files of the repository, binary files skipped. A tracked file under `.omc/state/` is reported by its path, since OMC state is not meant to be committed.
- `omc public-check --staged`: the added lines of the staged diff.
- `omc public-check --range <rev>`: the added lines of the diff against a revision, including the working tree.
- `--json` prints `{ ok, findings }` with the file, line, category and reason of each finding. Text output prints `file:line category`.

Exit codes: `0` clean, `1` findings, `2` error (not a repository, unreadable file, invalid configuration, more than one source).

Limits, all by design. The guard covers the commands above only; a private text sent by `curl`, another CLI or a plain `Bash` command is not checked. The `git push` check relies on the upstream (`@{push}`): a push without an upstream is not checked. The owner is pattern-based: a secret in a shape it does not know is not recognized. The guard does not depend on the other pre-tool switches.

#### Standing Consents (`permission-handler`, `pre-tool-enforcer.mjs`, `omc consent`)

Opt-in advance approval of one exact subject, for a `PermissionRequest` that the host would otherwise show the user. With `OMC_STANDING_CONSENTS=1`:

- A `Bash` command whose full text equals a consent is allowed. Shell metacharacters or extra text make it a different command, so no consent covers it.
- An `Edit`, `Write`, `MultiEdit` or `NotebookEdit` call whose resolved path equals an `edit` consent is allowed.
- A `WebFetch` call whose URL host equals a `webfetch` consent is allowed.

A consent is granted only from a terminal: `omc consent grant --bash <command> | --edit <path> | --webfetch <host>`, with `--max-uses N` (default 1), `--ttl 2h` (optional term) and `--global` (every project, not only the current one). With the switch on, the command refuses inside a Claude Code session (when `CLAUDECODE` is set) and needs an interactive stdin and a typed `yes`; in either case it exits 2 and records nothing. With the switch off the grant runs as before. `omc consent list` shows each grant with its status and use count. `omc consent revoke <id>` ends the scope of that grant (its project or global scope, with the given command, path or host), so the other grants of the same scope stop too, the older ones included.

A use is recorded under the consent-log lock before the allow is returned, so a failed or interrupted call still spends one use. A log that cannot be locked within one second decides nothing, and the normal permission flow asks. Deny rules still apply: a `PermissionRequest` exists only when the host would ask.

The log is `consents.jsonl` in the Claude config directory (`CLAUDE_CONFIG_DIR`), never in a project. With the same switch, `pre-tool-enforcer.mjs` denies a direct write to it by name: `Write`, `Edit`, `MultiEdit` and `NotebookEdit` to the log (links followed), and a `Bash`, `PowerShell` or `Monitor` command that names the log in any letter case or contains `consent grant` (also as text of another command, such as a `git commit -m` that mentions it, by design). These are name checks. A write that reaches the log without naming it (a glob, a variable, a script the model writes and runs) is not denied, so the log is not sealed against the model.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_STANDING_CONSENTS` | (unset) | Only `1` enables consent use and the log protection. Any other value leaves them off. |

The `PermissionRequest` matcher in `hooks/hooks.json` covers `Bash|Edit|Write|MultiEdit|NotebookEdit|WebFetch`.

Limits: an `edit` consent names one path and a `webfetch` consent one host, with no patterns. The `edit` subject is the path as written under the working directory and is not resolved through links, unlike the log protection.

#### Team Runtime Variables

One opt-in variable of the team runtime (`src/team/`). It leaves behavior unchanged when unset.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_TEAM_KILL_PANE_TREE` | (unset) | Set to `1` to terminate all descendant processes of a worker's tmux pane before the pane is killed (SIGTERM, then SIGKILL after 2 seconds for survivors). A descendant is signalled only when its process start identity could be read when the process list was read, it has the same parent in a second read of the process list and every ancestor between it and the pane's root process has the same parent in that read too (a process below one that was replaced by an unrelated process is not signalled, even when its own parent number is unchanged; a process below an ancestor that changed parent between the two reads, for example one that exited and left it to the init process, is skipped too), and the identity is unchanged when the signal is sent, so a PID that was reused or whose identity cannot be read is skipped. In team shutdown (ordinary, forced, or ended by the acknowledgement timeout) the process list is read three times for each worker with a live pane: before the first request to exit goes out, because a worker that follows the request exits during the wait and a descendant that left the provider's process group is then no longer below the pane's root, once more before the launch attempt is loaded, and a third time under the launch lock of the attempt, once it is current and accepted and its retirement is recorded, right before the worker's provider is terminated (the launch lock is held for that read: tens of milliseconds as a rule, and as long as its tmux and `ps` calls take when they are slow; the read is two membership proofs, two reads of the pane's root (5 seconds at the most each) and two reads of the process list (2 seconds at the most each), and the `list-panes` query of a proof has no limit of its own, so no upper bound is given; a call that does not wait for that lock fails at once meanwhile; a descendant the worker started while the shutdown waited for that lock is in no earlier read, and is reparented once the provider is gone); the descendants of the three reads are signalled only after the provider is gone. The read at the launch lock is persisted next to the retirement record of the launch attempt before the provider is terminated (the file goes once the cleanup has succeeded), so a leader interrupted after the provider is gone and before the signal does not lose it: a retry of the same shutdown, scale down or rollback signals that capture, which it could no longer read (a retry whose attempt had no capture persisted reads the pane again, as before). In shutdown and scale down the read taken before the first request to exit is written to that capture before the request goes out (a worker that follows the request exits, and a leader interrupted from then on would otherwise have no copy of it), and the read taken before the launch attempt is loaded is added to it at the launch lock (a worker that exited meanwhile leaves them as the only identities there are, and a retry cannot read them from a dead pane); the capture is a list of trees, each signalled only while its processes still have the start identity recorded. While the workers are waited for (the acknowledgements of a shutdown, the drain wait of a scale down) the pane is read again at every poll, since a worker that has not exited yet may start a descendant that leaves its process group and then exit with the pane's root: each tree that is not held yet is written to the capture at once and signalled with the others. When the first write fails, or when there is no launch attempt to write it with (missing, of an earlier version or of another identity), no request to exit or drain goes out (a write that fails during the wait is tried again at the next read; a tree that is still unwritten when the wait ends is held by the leader, signalled with the others and written with the capture of the fence, which stops before it terminates a provider when it cannot write): the shutdown ends preserved (`provider_cleanup_unverified`) and the scale down fails as a retryable operation (`pane_tree_capture_unsaved`). A capture is used only while the switch is on (a capture left by an earlier run is ignored with it off, and nothing is signalled), and when the operation ends before any provider was terminated, the capture of a worker that is known to go on is removed again (that of a worker that rejected a shutdown; in a scale down that stops before its effects, that of a worker whose pane is alive), while the capture of a worker that accepted the shutdown or has not answered, and in a scale down that of a worker whose pane is dead or cannot be read, stays until the retirement of its launch attempt, since such a worker may have exited and the capture is then the only record of what it started. A retry that finds a capture reads the pane again at the launch lock all the same (the provider may still be live, for example when its termination failed, and have started descendants since) and replaces the capture with the union of what it held and the new read, so no identity persisted by an earlier run is dropped. A capture that cannot be written stops the retirement before the provider is terminated. A scale down reads and signals the same way (the first read before the workers are asked to drain, the second before the launch attempt is loaded, the third at the launch lock). A descendant started between the last read and the signal that ends the provider is not signalled: the read and the signal are not atomic. The same holds for the wait: a worker can start a descendant that leaves its process group after the last read of a poll, write its acknowledgement and exit before the leader looks at it, and then the pane is gone for every later read. Nothing the leader does closes that window; it would need the worker to report its descendants before it exits, which is a change of the exit protocol, not of this cleanup. The paths that roll back a start or a scale up with a launch attempt, a failed launch, a recovery pane that is rolled back and the replacement of a dead worker send no request to exit: they read the process list once, at the launch lock, right before the worker's provider is terminated (the same read as the third read above), and signal it first in their cleanup, before the pane is looked at or killed, so a descendant that left the provider's process group is signalled also when the pane is already dead by then; the kill of the pane reads the process list once more, for what is still below its root, and proves the pane to be a pane of the team again after that read before it signals the tree (a pane that has left its target meanwhile is not signalled and not killed: the kill is refused with `owned_pane_membership_unverified`). The cleanup runs under the launch lock, so there the lock is held for the signal (a wait of 2 seconds before SIGKILL when a descendant was signalled) and for that second read and its membership proof as well, not only for the first read, and a call that does not wait for the lock fails at once meanwhile. Every read of the tree (the ones before the requests to exit, and the ones at the launch lock) is made only of a pane that the kill of the pane would not refuse: not the pane of the leader, not a reserved one, and a pane that shows, before and after that read, to be a pane of the provider target the team recorded for it (the membership proof that precedes the kill of the pane), so a pane that has left that target and may have been repurposed is not read; in the replacement of a dead worker the pane must also prove to be a pane of the team through the adoption that precedes the kill of that pane. What is not read is not signalled. A scale up that rolls back a pane whose launch never started has no provider to wait for and reads the process list only when it kills the pane. The read is made while the leader ends the provider: when the provider ended earlier (on its own, or through the bootstrap in the pane or the activation gate), a descendant that left its process group is outside the tree of the pane and is not signalled. The pane's root process is not signalled. The root is read twice (`#{pane_pid} #{pane_dead}`), before and after the process list reads, and the tree is used only when the pane is still alive on the same root PID and the process on it has the start identity read at the beginning, so the children of an unrelated process that took over a reused root PID are never taken for descendants. Only tmux panes are affected, and only when the team records a tmux server identity; without one the switch does nothing. |

#### Stale Run Reporter (`stale-run-reporter.mjs`)

`session-start.mjs` runs the unattended-run **watchdog** and run reconciliation in separate child processes (no separate hook entries). Each gets up to one second so slow state reads cannot block session restore. They run after the compact restore is claimed, and outside a repository they read the unscoped state root (`OMC_STATE_DIR/non-git`, or `~/.omc`). The watchdog scans the resolved `.omc` state root for persistent unattended-mode state files — ralph, autopilot, team, ultragoal — left `active: true` with a stale mtime and surfaces them as advisory context, split into two categories.

- **`[STALE RUN]`**: the signature of a run whose process died mid-flight. The message names the mode, approximate age, and state path, and points at reclaiming the state via `/oh-my-claudecode:cancel` or re-entering the mode.
- **`[AWAITING CONFIRMATION]`**: the run is parked on a confirmation prompt and has emitted no activity since `awaiting_confirmation_set_at`. It is reported separately so a live-but-paused run is not called dead; the message names the mode, session, `since` timestamp, and state path, and points at answering the prompt or cancelling if the run is gone.
- **Threshold**: 2 hours of mtime silence (matching the persistent-mode freshness window); tunable via `OMC_STALE_RUN_HOURS`.
- **Confirmation expiry**: the waiting category requires the marker to be the file's last write — `awaiting_confirmation_set_at` must parse, must not be in the future, and must be within a few seconds of the state file's mtime. `keyword-detector.mjs` writes both in the same atomic write, so a genuinely parked run keeps them aligned no matter how old it is; a leftover flag on a file that was written again afterwards has an mtime later than `set_at` and falls back to `[STALE RUN]`.
- **Coverage**: both layouts — legacy `.omc/state/<mode>-state.json` and session-scoped `.omc/state/sessions/<sessionId>/<mode>-state.json`. The starting session's own state is excluded; malformed state files are ignored, never findings.
- **Doctrine**: the watchdog observes and reports only. It never mutates state, never resumes a run, and never infers approval — reclaiming a dead run (`/oh-my-claudecode:cancel` to clean up, or re-entering the mode to resume from artifacts) is always a human decision.


#### Provider session hooks (`scripts/provider/`)

Hooks of sessions and `omc team` workers that run on an alternative provider (see `docs/PROVIDER-WORKERS.md`). They are **not** listed in `hooks/hooks.json`: the provider launcher writes them into the `--settings` copy of the session it starts, so they exist only in provider sessions and nothing changes elsewhere. The scripts take their input from stdin like every other hook, run with `node`, and need no build.

| Script | Event and matcher | What it does | Enable |
|---|---|---|---|
| `provider-bash-guard.cjs` | PreToolUse, `Bash\|Edit\|Write\|MultiEdit\|NotebookEdit\|Read\|Grep\|Glob` | Denies commands that start `claude` or its wrappers, printing the environment, reading credential files, `git push`, `git stash`, writes to the git configuration and to `.git`, writes to the supervision configuration (host settings, hooks, plugins), stopping the provider proxy, a literal stop word (`kill`, `systemctl`, `tmux`, ...) anywhere in the text, a program word that a glob or a brace spells as a stop word, the process files `/proc/self`, `/proc/thread-self` and `/proc/<pid>`, and a glob on credential files; the bullets below give the exact rules and the named residuals | `OMC_PROVIDER` set in the session env (written by the launcher); lists come from `OMC_PROVIDER_GUARD` |
| `provider-hook-need.cjs` | PreToolUse, `AskUserQuestion`; and without a matcher for the call counter | Denies `AskUserQuestion` with a request to write one `NEED:` line and finish; counts tool calls per task and denies past the limit, except a single `omc team api` command that claims, transitions, releases, renews, reads or sends a message for a task (a worker can still report or hand back the task; such commands are not counted) | Denial: always registered for workers. Counter: `OMC_PROVIDER_MAX_TOOL_CALLS` above 0 or a `max_tool_calls` field in the task file (default 0 = off) |
| `provider-hook-rescue.cjs` | PreToolUse, PostToolUse, PostToolUseFailure, `Bash` | Counts failed check runs (test, build, typecheck, lint) with the same failure signature and no progress, denies the next run until the advisor is consulted, parks the task after the consultation limit | `OMC_PROVIDER_RESCUE` = `shadow` (log only) or `active`; default `off`; `OMC_PROVIDER_RESCUE_THRESHOLD` (default 2), `OMC_PROVIDER_RESCUE_ADVISOR_LIMIT` (default 2) |

- **Exit codes and failure behavior**: every hook exits 0 and speaks through its JSON answer. The guard and the `AskUserQuestion` denial are fail-closed: a missing script, a damaged input or a crash of the script produces a deny answer. The call counter and the rescue hook are fail-open: an unreadable or unwritable state file lets the call through.
- **Timeouts**: 10 seconds per hook entry in the generated settings; the rescue hook waits at most 2 seconds for its state lock.
- **State**: `<state dir>/tasks/<task key>/calls.json` (call counter), `<state dir>/tasks/<task key>/counter.json` (rescue counter), `<state dir>/rescue/rescue.jsonl` (events without command text or secrets), `<state dir>/rescue/<signature>.question.txt` (the question of the consultation, with the error line redacted). The task key is `OMC_PROVIDER_TASK_ID` or `session-<session id>`.
- **Limits of the guard**: the command parser is a heuristic. It does not see commands hidden in scripts, interpreters (`python -c`, `node -e`), `echo ... | bash` or variables, so it reduces mistakes and does not form a security boundary.
- **The stop rule and the environment rule of the guard**: two text rules, no reading of shell syntax. (1) When the text of a Bash command holds anywhere (also in quotes, a here-document, a commit message, after a redirect, escaped, behind a path, glued to an option or in ANSI C spelling) a word that ends or stops processes, units, sessions or the machine (`STOP_WORDS`, one list: `kill`, `pkill`, `killall`, `killall5`, `skill`, `snice`, `sendsigs`, `killproc`, `slay`, `rkill`, `start-stop-daemon`, `systemctl`, `loginctl`, `machinectl`, `busctl`, `gdbus`, `dbus-send`, `qdbus`, `telinit`, `halt`, `poweroff`, `reboot`, `shutdown`, `fuser`, `screen`, `byobu`, `zellij`, `tmux`, `cgroup.kill`, `cgroup.freeze`, `sysrq`, `sysrq-trigger`, and `init 0|6`, also behind a path as in `/sbin/init 6`) or a word that prints or names the environment (`env`, `printenv`, `export`, `declare`, `typeset`, `set`, `compgen`, `environ`, `ANTHROPIC`, `${!`, a glob in a `/proc` path, `ps` with an option word that holds the letter `e` (`eww`, `aux e`, `-e`, `-ef`, `--format e`; the word `ps` itself is read in any letter case, with an `.exe` suffix and also behind a path, as in `/usr/bin/ps eww` or `C:\Windows\System32\PS.EXE`), the command is refused. The price is that an option word of `ps` that merely holds the letter `e` is refused too, so the harmless `ps -ef` is refused as well. A word counts when no letter, digit, underscore or dash stands next to it. The messages say why and what to do instead. The Windows and PowerShell killers are refused by the same rule (`taskkill`, `tskill`, `pskill`, `Stop-Process`, `spps`, `Stop-Service`, `Restart-Service`, `logoff`, `rundll32`, and the already listed `shutdown`), the names in any letter case and each also with an `.exe` suffix, as in `TASKKILL.EXE` or `C:\Windows\System32\taskkill.exe`, and the object tools count as a pair of words anywhere in the text (`wmic` with `process`, `Invoke-CimMethod` or `Invoke-WmiMethod` with `Terminate`, `sc` with `stop`, `net stop`). The environment words differ from the stop words in the letter case: the environment rule reads them in any letter case, so the PowerShell, .NET and cmd forms of the same work (`ENV`, `Env:`, `$env:`, `gci env:`, `Get-Item Env:`, `Get-ChildItem env`, `Get-Variable`, `gv`, `dir variable:`, `GetEnvironmentVariable`, `GetEnvironmentVariables`, `%ANTHROPIC%`, `SET` in cmd) are refused by the same rule, and the price is that a text holding such a word in any letter case is refused.
- **Windows machine shutdown and session end**: the stop rule reads, in any letter case and with an `.exe` suffix, also behind a full path, the PowerShell and Windows commands that stop, restart or suspend the machine or end a session (`Stop-Computer`, `Restart-Computer`, `Suspend-Computer`, `Win32Shutdown`, `Win32ShutdownTracker`, `InitiateSystemShutdown`, `InitiateSystemShutdownEx`, `InitiateShutdown`, `ExitWindowsEx`, `SetSuspendState`, `psshutdown`, `tsdiscon`, `rwinsta`, `Stop-VM`, `Restart-VM`, `Disconnect-RDUser`, with the already listed `logoff` and `shutdown`), and `Win32_OperatingSystem` together with `Invoke-CimMethod`, `Invoke-WmiMethod` or `InvokeMethod` counts as a pair of words anywhere in the text, like the existing pairs; the case of the thread: `powershell.exe -NoProfile -Command "Stop-Computer -Force"`; the price: the same words in a message or a search are refused too, while `Get-ComputerInfo`, `Get-VM` and `Get-CimInstance -ClassName Win32_OperatingSystem` pass.
- **The service, process and container managers**: the same stop rule reads, in any letter case, with an `.exe` suffix and behind a full path (`/usr/sbin/service`), the service and job manager words (`service`, `invoke-rc.d`, `rc-service`, `rc-update`, `initctl`, `update-rc.d`, `sv`, `s6-svc`, `s6-rc`, `runsv`, `supervisorctl`, `launchctl`, `pm2`, `forever`, `lxc-stop`, `lxc-destroy`) and the service script paths `/etc/init.d/` and `/etc/rc.d/` anywhere in the text, and a container or machine tool (`docker`, `podman`, `nerdctl`, `ctr`, `crictl`, `kubectl`, `lxc`, `incus`, `virsh`, `vagrant`, `multipass`, `docker-compose`, `systemd-run`) together with a stopping verb (`stop`, `kill`, `restart`, `rm`, `down`, `delete`, `destroy`, `shutdown`, `reboot`, `pause`, `scale`, `prune`, `terminate`, `halt`, `poweroff`, `suspend`) counts as a pair of words anywhere in the text, like the Windows pairs; the price: `sudo service foo stop`, `supervisorctl stop all`, `launchctl unload x`, `docker rm x` and also `git commit -m "restart the service"` are refused, while `docker ps`, `kubectl get pods` and `git status` pass.
- **Exceptions**: only patterns that match the WHOLE command: the worker channel `omc team api` in its exact form; `kill [-SIGNAL|-s SIGNAL|-n N] N...` with literal numbers from 2 to 9999999; one plain read-only tmux call from the short list (`tmux ls`, `list-sessions`, `list-windows`, `list-panes`, `list-clients`, `has-session -t name`, `capture-pane -p` (own pane only: no target in any form, and only while the environment holds both `TMUX` and `TMUX_PANE`), `display-message -p`, `show-options`, `tmux -V`; a format is one word in quotes with the `#X` and `#{name}` forms of the tmux format table only, without `pane_search_string`); and literal environment assignments that print nothing (`export NAME=value`, `declare` or `typeset` with `-r -i -a -A -l -u -g` and `NAME=value`, `set -e`, `set -eu`, `set -euo pipefail`, `env NAME=value command`), alone or chained with `&&` or `;` with commands that hold none of the words. Values hold only letters, digits and `_ . / : @ % + , = -`. The names `TMUX` and `TMUX_PANE` are never such an assignment: a command that sets them is refused (see Targets of tmux).
- **Targets of tmux**: `capture-pane` reads the screen and the history of a pane, so the rule passes it only without a target and with no other flag (`tmux capture-pane -p [-J] [-e] [-S n] [-E n]`; `-S -`, the whole history, is refused), and only while the hook's environment holds `TMUX` (the server) and `TMUX_PANE` (the pane the worker runs in), both set and not blank: without them tmux would capture the active pane of another session, so the call is refused with a message that says so. The pairing is the guard's reading of tmux (`TMUX` names the server, `TMUX_PANE` the pane id); it is not checked against the tmux source. A target in any form (`-t x`, `-pt x`, `-tx`, `-t` in any place among the options, `-t $TMUX_PANE`) is refused with a message that names the own pane. A command that sets `TMUX` or `TMUX_PANE` (`export`, `declare`, `typeset`, `readonly`, `local`, a plain assignment, a prefix before a command, `env TMUX_PANE=...`, the appending form too) is refused, because the setting points the next call at another server or pane. A text that only writes `TMUX=` or `TMUX_PANE=` is refused by the same rule, since the guard cannot tell a search from a setting (the price: `grep TMUX_PANE= f`; the Grep tool searches the same text). The other calls with a target (`list-panes -t`, `list-windows -t`, `list-clients -t`, `has-session -t`, `display-message -p -t`, `show-options -t`) stay allowed on purpose: they print session, window and pane names, ids, paths, titles, start commands, flags and option values, not the screen or the history of a pane. The format rule refuses `pane_search_string` (the text searched for in the copy mode of a pane) by name. The price, accepted: a worker that runs in tmux still reads the names and metadata of the other sessions and panes, and a title or start command of another pane may hold a token that its program put there. The guard does not read scripts, so a helper that calls `tmux capture-pane -t` itself (for example `skills/project-session-manager/lib/tmux.sh`) runs outside this rule.
- **Stop words and environment words**: a literal stop word (`kill`, `pkill`, `killall`, `systemctl`, `loginctl`, `tmux`, `shutdown`, `reboot` and the rest of the list) or a literal environment word (`env`, `printenv`, `export`, `declare`, `set` and the rest) is refused wherever it stands, also in quotes, a message, a path or after a redirect. The allowed forms are `kill [-SIGNAL] <pid>` with a literal pid from 2 to 9999999 (`kill 4242`, `kill -9 4242`), one plain read-only tmux call (`tmux ls`), and the environment assignments that print nothing (`export NAME=value`, `set -eu`, `env NAME=value command`).
- **Word spelled by a glob or a brace**: a word that a glob or a brace spells as a stop or environment word (`k?ll 1`, `/bin/k[i]ll 1`, `{k,k}{i,i}{l,l}{l,l} -9 -1`, `print?nv`, `cgroup.k?ll` as a redirect target) is refused in any position of the command. The price: `ls s*`, `ls e[n]v` and `ls src/k*.ts` are refused too, because the member can spell `set`, `env` or `kill`. A program name taken from a variable (`$CMD -9 -1`) is not read and passes; it is a named residual. A substitution that spells a stop word (`$(echo k)ill 1`, `` `echo k`ill ``, `ki$(printf ll) 1`) is refused, because the suffix `ill` matches `skill`.
- **Process files**: `/proc/self`, `/proc/thread-self` and `/proc/<pid>` are refused by name, also through a brace group with a slash, and a glob inside a `/proc` path is refused by the environment rule. `/proc/cpuinfo` passes.
- **Credential files**: a glob (`*`, `?`, `[`) in a word that holds `.cred` is refused, and so is a glob whose member can spell a credential file name (`.cr*.json` spells `.credentials.json`). This narrow rule stays after the cut: a glob on a credential file is not a generic glob refusal.
- **ANSI C quoting**: numeric escapes (`\0` to `\777`, `\xHH`, `\uHHHH`, `\UHHHHHHHH`) and the control escape `\cX` are decoded the way Bash joins the word. A NUL ends the span for the stop words, so `$'kill\c@'` is refused as `kill`, and `dec$'\0'lare` is read as `declare`.
- **Refuse on doubt (kept)**: a command over 16384 characters is refused before the text scan; a NUL byte in the command text is refused; the quiet exception `env NAME=value command` needs a real command; a command nested deeper than five bodies is refused.
- **No longer refused**: globs, braces and expansions in arguments (`ls *`, `rm -rf dist/*`, `for i in {1..3}`), pipes, `xargs`, `find -exec`, wrappers with an expansion, nested shells and interpreters with an expansion (`bash -c "$T go"`, `python3 "$f"`), and commands with two or more expansions. A stop word written literally is still refused.
- **Known limits**: the guard reads literal command text only, so a command built at run time is not caught. Examples: a program name assembled from variables after a wrapper, `a=pri; b=ntenv; flock /dev/null "$a$b"`; a shell body assembled by `printf` and fed to `xargs`, `printf '%s%s\n' pri ntenv | xargs -I % sh -c %`; a program name spelled with hex escapes inside a command substitution, `cmd=$(printf '\x6b\x69\x6c\x6c -9 -1'); find . -maxdepth 0 -exec bash -c "$cmd" \;`; and an extglob group that spells a stop word, `bash -O extglob -c '/bin/k@(ill) -9 -1'`. The guard is a guard rail, not a sandbox.
- **Named residuals** (not refused; the guard does not read the syntax): a program name taken from a variable or a substitution (`$CMD -9 -1`); a program after a wrapper option that takes an argument; a body built by an expansion and run by a nested shell, an interpreter, `xargs` or `find` (`bash -c "$T go"`, `python3 "$f"`, `xargs bash -c`); a pipe into a shell whose text is built from pieces (`printf '%s%s\n' pri ntenv | xargs -I % sh -c %`); an extglob group that spells a stop word (`k@(ill) -9 -1` run under `bash -O extglob -c` or after `shopt -s extglob`, and `/bin/k@(ill) 1`): the guard reads no extglob operator (`@(...)`, `?(...)`, `*(...)`, `+(...)`, `!(...)`) and splits the text on the parentheses before any glob reading, so the word holds no stop word and Bash expands it to `kill`; a glob member outside the group is read by the glob rule and may still be refused.
- **Error text out of the rescue command**: the guard reads stop and environment words anywhere in a command, quotes included, so the error line of a check run must not stand in the consultation command: a line such as `Cannot set properties of undefined` would make the guard refuse the prescribed command, the consultation would not run, and the gate would keep denying check runs. The rescue hook therefore writes the question of the consultation (the redacted error line included) to `<state dir>/rescue/<signature>.question.txt`, and the prescribed command is `provider-advisor < "<that file>"`: the advisor reads its question from stdin when it gets no argument. The command holds only the advisor name, the flags of the session and the file path; the guard's rules are unchanged. If the file cannot be written, the question goes in the command without the error line (`no error text`), so the consultation still runs.
- **Variables the hooks read from the session env block**: `OMC_PROVIDER`, `OMC_PROVIDER_GUARD`, `OMC_PROVIDER_STATE_DIR`, `OMC_PROVIDER_TASK_ID`, `OMC_PROVIDER_MAX_TOOL_CALLS`, `OMC_PROVIDER_RESCUE`, `OMC_PROVIDER_RESCUE_THRESHOLD`, `OMC_PROVIDER_RESCUE_ADVISOR_LIMIT`, `OMC_PROVIDER_ADVISOR_COMMAND`, `OMC_PROVIDER_ADVISOR_MODEL`, `OMC_PROVIDER_PROFILES_FILE` (the rescue hook loads the profile to check the advisor model), `OMC_PROVIDER_ADVISOR_JOURNAL` and `OMC_PROVIDER_ADVISOR_INPUT` (the rescue hook builds the consultation command from them), `OMC_PROVIDER_FILE_ROOT` (base for the file tools, otherwise `OMC_TEAM_WORKTREE_PATH`), `OMC_PROVIDER_FILE_ROOT_REAL` (the canonical task directory pinned by the setup; needed when the task directory is a symbolic link or lies under one).
- **Related opt-in variables outside the provider hooks**: `OMC_PROVIDER_MODEL_PREFIXES` (read by `pre-tool-enforcer.mjs`: model ids with a listed prefix and a context suffix such as `[1m]` pass the forceInherit model gate for a non-Claude provider; unset = unchanged) and `OMC_ALLOW_LOOPBACK_PROXY_PORT` (read by `src/config/models.ts`: one explicit loopback port accepted as `ANTHROPIC_BASE_URL`; unset = unchanged). The provider session settings set both; see `docs/PROVIDER-WORKERS.md`. `OMC_ACCOUNT_POOL` is set by the account session launcher: with the loopback port it marks the gateway as Anthropic, and without `OMC_PROVIDER` it turns the Bash guard on in its credential-only scope (`OMC_ACCOUNTS_GUARD`).
- **Advisor command called by the rescue hook**: `provider-advisor.cjs` is a command, not a hook. Its behaviour changes only through opt-in switches that are off by default: `OMC_PROVIDER_ADVISOR_INPUT=1` (shaped input and verdict mode with `OMC_PROVIDER_ADVISOR_PROTOCOL`), `OMC_PROVIDER_ADVISOR_JOURNAL=1` (consultation journal, with the required `--event` parameter) and `OMC_PROVIDER_ADVISOR_LIMIT=1` (consultation limit and top-model queue). Without them a consultation is a plain call that prints the answer of the advisor model; with the journal on, the command printed in the rescue package carries `--event test-failure --failure-no N`, and with the shaped input on its question is written with the `DECISION` field. See `docs/PROVIDER-WORKERS.md`.

---

## Context Management Hooks

Claude Code's context window is finite. During long sessions, compaction occurs and previous conversation content is summarized. OMC's context management hooks prepare for compaction, preserve important information, and maintain project-level memory.

### notepad

A compaction-resistant memory system.

- **Storage path**: `.omc/notepad.md`
- **MCP tools**: `notepad_read`, `notepad_write_priority`, `notepad_write_working`, `notepad_write_manual`
- **Behavior**: Information written to the notepad persists after compaction

The notepad supports three priority levels:

| Priority | Tool | Description |
|----------|------|-------------|
| Priority | `notepad_write_priority` | Information that must never be lost |
| Working | `notepad_write_working` | Current work-in-progress status |
| Manual | `notepad_write_manual` | Manually recorded notes |

Use `notepad_prune` to clean up old entries and `notepad_stats` to check status.

### project-memory

Manages permanent project-level memory.

- **Storage path**: `.omc/project-memory.json`
- **MCP tools**: `project_memory_read`, `project_memory_write`, `project_memory_add_note`, `project_memory_add_directive`
- **Related hooks**:
  - `project-memory-session.mjs` (run by `session-start.mjs`): Rescans and saves project memory when session starts
  - `project-memory-posttool.mjs` (PostToolUse): Updates memory after tool use
- **Reference frame (opt-in)**: With `OMC_PROJECT_MEMORY_FRAME=1` or `true`, the memory summary injected at SessionStart starts with a `[REFERENCE ONLY]` paragraph: the summary is heuristic and not current truth, and the current task and the user's latest instruction take precedence. The summary is built with its identifiers (hot paths, build commands) written exactly and its prose cleaned, as described under the opt-in text cleaning below, and the frame is added after that. This weakens the duty to keep user directives after compaction, which is why it is a separate switch. Without the variable, or with any other value, the summary is unchanged. SessionStart runs the built `dist` files. With a build that predates this change, it keeps the bare summary even with the frame on. A release build contains this path.
- **Multi-session contract**: Both writers acquire `withProjectMemoryLock` (see `src/lib/file-lock.ts`) before reading or rewriting `project-memory.json`. Concurrent sessions in the same workspace serialize through this lock, so lost-update races between parallel Claude sessions are impossible. See `tests/integration/concurrent-project-memory.test.ts` for the regression guard.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_PROJECT_MEMORY_FRAME` | (unset, off) | `1` or `true` adds the `[REFERENCE ONLY]` frame to the memory summary. Unset or any other value leaves the summary unchanged. |
| `OMC_START_STABLE_FIRST` | (unset) | `1` or `true` prints the start-context sections whose hash held for the last five runs before the others. It orders the sections the budget already selected, so the set of sections is the same either way. |
| `OMC_START_FINGERPRINT` | (unset, off) | `1` or `true` turns on the recording described below. Unset, the file is not written, so `omc doctor cache` has no sections to report and `OMC_START_STABLE_FIRST` has no history to read. |

Every SessionStart run that prints context appends one line to `<state>/state/start-fingerprints.jsonl` (only when `OMC_START_FINGERPRINT` is `1` or `true`): for each section, its marker, its byte count, its sha256 and its position. The marker is the first line when it is a bracketed heading or an opening tag, at most 60 characters of it, and `(unlabelled)` otherwise. A heading is written as it is, so it must not carry a secret; no section body is written, and the last 50 runs are kept. `omc doctor cache [--json] [--runs n] [--sessions n]` reads the file and reports which sections change between runs, and the share of the first turn of recent sessions that is read from the prompt cache.

Two types of data are stored in project-memory:

- **Notes**: Learned facts about the project (architecture patterns, bug history, etc.)
- **Directives**: Instructions to follow when working on the project

### pre-compact

Preserves important state immediately before compaction.

- **Event**: PreCompact
- **Behavior**: Summarizes and preserves the current work state, in-progress TODOs, and critical context
- **Output**: Writes the checkpoint file and prints nothing to stdout. Claude Code takes PreCompact stdout as a compaction instruction.
- **Purpose**: Retains essential information so work can resume after compaction

### Context Preservation Strategy

OMC's context management hooks cooperate with the following strategy:

```
Session Start
  → Load project-memory
    → [Work in progress]
    → Write important info to notepad
    → Update project-memory
      → [Compaction fires]
      → pre-compact preserves state
        → [After compaction]
        → Restored via notepad / project-memory / wiki index
```

---

### Autonomous project memory (`OMC_AUTO_MEMORY`, opt-in)

Set `OMC_AUTO_MEMORY=1` to have SessionStart start a background rebuild of the project memory from earlier sessions (the detached `scripts/auto-memory.mjs` child; the hook does not wait for it). The commands and the store are described under `omc memory` in `REFERENCE.md`. The `[AUTO MEMORY]` block is the summary of the store. With the untrusted-data envelope on and the project memory frame off, the summary is framed as transcript text. The default is off; without the variable SessionStart adds no block and starts no rebuild.

### Conflict hint (`OMC_CONFLICT_HINT`, opt-in)

Set `OMC_CONFLICT_HINT=1` to have `post-tool-rules-injector.mjs` name the git conflict blocks of a file that a Read opens. The hint is one line, `Merge conflict markers: N conflicts in <path>, at L<start>-<end>, ...`, placed before the rules and the directory context. It lists the first ten blocks and counts the rest. It is added only when the Read starts at line 1 (`offset` empty or 1), the file is a regular file of at most 2 MB, and the text contains `<<<<<<< `. The line ends with the conflict tools (`conflict_list`, `conflict_resolve`) when the `conflict` group is on with `OMC_ENABLE_TOOLS`, and with the `fix-merge-conflicts` skill otherwise. The default is off; without the variable the hook output is the same as before. The hook script reads this variable, and it is not in the environment inventory.

### Opt-in text cleaning (`scripts/lib/context-text-sanitize.mjs`)

**Untrusted-data envelope (opt-in).** The file text that four hooks copy into their messages is framed as data, not instructions: the directory context and the rules (`post-tool-rules-injector.mjs`, `post-tool-directory-context-injector.mjs`), the descriptors of skills with `scope: 'project'` (`skill-injector.mjs`), and the wiki index at SessionStart (`session-start.mjs`, in the parent process). The frame is four lines, the same as the TaskOutput envelope: it says the text is untrusted data from `file-content`, and it ends with `[end of untrusted data]`. A closing marker inside the text is escaped first. The frame is added after the text is cut, and it counts against the hook's budget: the rules and directory output stays within 9000 characters, a project descriptor stays within its 1000 characters, and a wiki block at SessionStart is never cut, so it is left out whole when it does not fit. The notepad and the project memory block do not get the frame (the project memory has its own frame, see `OMC_PROJECT_MEMORY_FRAME`). Set `OMC_UNTRUSTED_ENVELOPE` to `1` or `true` to turn it on; the variable is read by the scripts only, not by `src/`, so it is not in the environment inventory. Unset, empty or any other value leaves the output as it was before the envelope existed. The eval harness passes only `EVAL_*` variables, so `EVAL_OMC_UNTRUSTED_ENVELOPE` is read when `OMC_UNTRUSTED_ENVELOPE` is unset. The frame is written around cleaned text when `OMC_CONTEXT_TEXT_SANITIZE` is on; the two switches are independent.

Set `OMC_CONTEXT_TEXT_SANITIZE` to `1` or `true` to clean the text that hooks copy into their messages from files, transcripts, state files and process output. Without the variable the hooks write the same text as before. Each hook listed below loads the module only when the variable is on. The project memory formatter loads the module only in the framed path, and the default summary does not depend on it (see `OMC_PROJECT_MEMORY_FRAME` above).

The cleaning is fail-open: if `scripts/lib/context-text-sanitize.mjs` cannot be loaded while the variable is on, each hook writes its text uncleaned, as it did before the switch existed. No hook stops, skips the message or changes its other output because of a failed load.

The text that a hook writes is cleaned in one place, where the hook emits it, so that no branch can skip the cleaning: an early return, a delegation to the bridge or to a module in `dist`, a fallback, an error notice or a refusal. `persistent-mode.mjs` writes every Stop output through `emit()`, `pre-tool-enforcer.mjs` every PreToolUse output through `emitPreToolUseOutput()`, and `post-tool-verifier.mjs` cleans its one output before it writes it. `runs-reconciler.mjs` and `stale-run-reporter.mjs` are SessionStart advisories: each returns its cleaned text to `session-start.mjs`, which writes that text into its own SessionStart output. `cleanHookOutput` cleans only the text fields of an output (`reason`, `message`, `systemMessage`, `stopReason`, and `additionalContext` and `permissionDecisionReason` of `hookSpecificOutput`) and copies every other field (`decision`, `permissionDecision`, `updatedInput`, the flags) as it is; it also cuts each text to 20000 characters, keeping the start (40 %) and the end, with a line that counts the omitted characters. A value that the model has to give back in full is not cut: the `/goal` objective that the enforcer and the Stop hook show (the enforcer compares the objective that is typed back), and the story id of the approval tag. The last place of such a value is kept whole and the 20000 characters apply to the text around it, so a text that holds one can be longer than 20000 characters by the length of the value, the same as with the switch off, where nothing is cut (`capText` and `cleanHookOutput` take the values as `whole`). `session-start.mjs` cleans the parts one by one instead, because its context carries envelopes whose tags a block-wide cleaning would neutralize: the version drift message, the update notice, the Jev messages and the numbers of the restored Ralph loop (each cut to 20 characters), and the messages for the user are cut to 20000 characters. The context itself keeps its own budget (`OMC_SESSION_START_CONTEXT_BUDGET`, 6000 characters by default). A section that does not fit in what is left of that budget is cut by whole lines when `OMC_CONTEXT_TEXT_SANITIZE` or `OMC_PROJECT_MEMORY_FRAME` is on, so a path or a command is never left half written: the closing tag of the section stays, and when not even its first line fits, the omission notice is written instead. With both switches off it is cut by characters, as before.

- Control, format and bidi characters and the other invisible characters of the set (see `scripts/lib/context-text-sanitize.mjs`) become spaces; in multi-line blocks line feed and tab are kept. The closing markers of the envelopes (`</notepad-context>`, `</session-restore>`, `</project-memory-context>`, `</auto-memory-context>`, `</mnemosyne>`, `</skill-metadata>`, `</project-registers>`, `</top-of-mind>`) and both `<system-reminder>` tags have their `<` replaced by `<\`, so cleaned text cannot close an envelope early. This goes beyond removing invisible characters.
- Identifiers and prose are written differently. A name that a message gives the model to open, run, type or pass to a tool (a file name or path, an agent name, a skill path, a session id, a command) is an identifier: it is never cleaned, because cleaning would turn a name with a removed character into a name that does not exist. It is written exactly, and when it contains a removed character, the start of a marker above or a leading double quote, as a double-quoted JSON string with `\uXXXX` escapes (one escape per UTF-16 unit) that decodes to the exact name. A limit on an identifier counts its written form, after the escapes, and a name over the limit is replaced by the notice `[identifier of N characters not shown]`, never cut: a part of a name is another name. Text that is cut to a budget is cut at a line, so the line of an identifier is whole or gone, and the cut text ends with a line `…`. The prose around the identifiers is cleaned, and cleaning a block that already holds written identifiers leaves them as they are. A block that another module composes (a header, a notice or a list around the text of a document) is handled by the hook that cleans it: the hook asks the module for the names it wrote, through read-only accessors that mark nothing as injected, writes every occurrence of such a name in the block as an identifier, and cleans the rest. When a name was written as a JSON string, the block ends with one line that says to decode it. A name that the text already puts in double quotes (an attribute value such as `story-id="..."`) is replaced together with its quotes, because the written form is a quoted string itself. A built module without the accessor leaves the block cleaned as a whole, as before.
- `post-tool-verifier.mjs`: the whole message is cleaned and cut to 20000 characters where it is written. The TaskOutput summary is wrapped in an untrusted-output envelope (a closing marker inside the output is escaped). Running agent names are identifiers: written exactly, a name over 80 characters as the notice; at most 10 are listed, the rest as `+N more`; the counts are cleaned. A running agent entry without `agent_type` is listed as `unknown` with or without the switch; before, it dropped the whole summary.
- `code-simplifier.mjs`: the simplifier is told to open each modified file, so a name is never cleaned or cut. A name that contains a character the cleaning removes (or the start of a marker above) or that starts with a double quote is written as a double-quoted JSON string with `\uXXXX` escapes, which decodes to the exact name, and the message says so; every other name is written exactly as git prints it.
- `session-start.mjs`: the compaction registry (both paths), the checkpoint restore, the project memory summary and the notepad context are cleaned as blocks, and the project registers block is cleaned in its child step (the branch as host text, the file name as an identifier); the restored Ralph prompt is cleaned and cut to 500 characters. The identifiers in them are written exactly before that: the changed files of the compaction registry (a file over 250 characters as the notice), and in the checkpoint restore text the mode names (over 80 characters as the notice) and the PRD file, plan file and raw checkpoint paths that the text tells the model to consult (over 250 characters as the notice); a registry or restore text over its limit is cut by whole lines. In the project memory summary the hot paths (over 200 characters as the notice) and the build, test and lint commands (over 120) are written exactly and the summary is cut to its 650 characters by whole lines; this needs a build of the project memory formatter that takes the cleaning writers as its third argument, and with an older build the summary is cleaned as a block, as before (a release build contains both). The framed summary (`OMC_PROJECT_MEMORY_FRAME`) writes its identifiers the same way and cleans its prose with the module whether or not `OMC_CONTEXT_TEXT_SANITIZE` is on. On a workspace start it also runs the project memory rescan (`rescanProjectMemory`, which saves the memory), then reads the wiki index and the memory summary, which see the saved memory. The rescan, the wiki index and the run advisories each run as a child process with a 1 s budget; the summary is read in-process and only when the rescan finished, so a rescan cut off by its budget leaves the summary out. A step is skipped when less than 1.75 s of the 5 s budget is left. Outside a git repository the rescan, the wiki index and the memory summary do not run.
- `pre-tool-enforcer.mjs`: every text of every output is cleaned and cut to 20000 characters in `emitPreToolUseOutput()` (a refusal that quotes a path or a model name from the tool input, the model routing notices, the warnings of the shell checks, the reminders; `updatedInput` and the decision are not touched). The objective of the current /goal in the ultragoal deny reason is cleaned and cut to 500 characters. The expected objective is cleaned and not cut by the hook, because the model has to type it as a goal (the bound of 20000 characters applies to the text around it, so a reason with a long objective can be longer than that), and the guard compares the two objectives in their cleaned form, so a goal typed from the deny text matches an expected objective that contains a removed character.
- `persistent-mode.mjs`: every text of every Stop output is cleaned and cut to 20000 characters in `emit()`: the tool error notice that eight modes append (its tool name and error come from a state file), the mode lines (the autopilot phase), the stage prompts of a named workflow, and the reviewer prompt that the bridge composes. The Ralph task line is cut to 500 characters; the /goal objective in the Stop block is not cut (the bound applies to the text around it). The reviewer prompt quotes the original task, the completion claim and the earlier reviewer feedback verbatim, so when the bridge answers, the hook cuts the three of them to 2000, 1000 and 2000 characters (the bridge is not changed), and then `emit()` cleans the whole prompt. A story id in the approval tag is written as a JSON string when it holds a removed character, because the model has to copy the tag, and it is not cut either; the tag then carries the escapes and the prompt ends with the line that says to decode them.
- `post-tool-rules-injector.mjs` (directory context part, `scripts/post-tool-directory-context-injector.mjs`): the README and AGENTS text read from disk is cleaned before it is injected. The header `[Project README: <path>]` and the truncation notice, which tells the model to read that file for the rest, name the file, so its path is an identifier: it is written exactly (`getContextFilesForFile` gives the paths), also in the notice of a file over the injector limit, and the text around it is cleaned.
- `post-tool-rules-injector.mjs`: the text of the rules files read from disk is cleaned before it is injected. The path in each `[Rule: <path>]` header names the rule file, and the glob in `[Match: glob: <pattern>]` is the pattern that the model can match against a path, so both are identifiers and are written exactly (`getRulesForFile` gives them). `[Match: alwaysApply]` is fixed text.
- `top-of-mind.mjs` (through `skill-injector.mjs`): with `OMC_TOP_OF_MIND_DIRECTIVES=1` each high-priority directive of project memory is cleaned as a text block. `OMC_TOP_OF_MIND_TEXT` and `OMC_TOP_OF_MIND_FILE` are the user's own configuration and are written as they are.
- `skill-injector.mjs`: the name and the summary of each learned skill descriptor are cleaned before they are injected. The path is an identifier, because the model is told to read it: it is written exactly in the load line (as a JSON string, with a note that says so, when it holds a removed character) and, with every removed character as a `\uXXXX` escape, in the metadata JSON. The descriptor limit of 1000 characters counts the written text, after the escapes. The heading and the load line with the whole path always stay; the metadata tag stays whole or is left out, so it is never cut off before its closing tag; the summary is cut to the room that is left and is left out when less than 40 characters remain. When the heading and the load line alone are over 1000 characters, the limit yields and the 3000-character budget of the whole message decides whether the descriptor fits. A path whose written form is over 2000 characters is replaced by the notice in the load line.
- `wiki-session-start.mjs` (run by `session-start.mjs`): the wiki index text is cleaned before it is injected. The page files listed in the index (the model passes them to `wiki_read`) and the categories in its `## <category>` heading lines (the model passes them to `wiki_list`) are identifiers: they are written exactly (the page files of the wiki directory and the heading lines are the names), and the titles and summaries around them are cleaned.
- `runs-reconciler.mjs` (SessionStart advisory): the run and the session id are identifiers, written exactly (a written form over 200 characters as the notice); the time is cleaned to one line and cut to 200 characters; the whole message is cut to 20000 characters.
- `stale-run-reporter.mjs` (SessionStart advisory): the mode and the session id are identifiers, written exactly (over 200 characters as the notice), and so is the state file path (over 500 characters as the notice); the other fields are cleaned and cut to 200 characters; the whole message is cut to 20000 characters.

Left as cleaned text, with the reason. The text of documents is prose: the README and AGENTS text, the rules text and the notepad. The titles and summaries in the wiki index are display text: `wiki_read` takes the page file or its slug, not the title. The name and the scope of a learned skill in its heading are labels: the model loads the skill by its path, which is exact, and the triggers in the metadata are exact too. The `Last updated` time of the wiki index is a time. The objective of a /goal and the Ralph task are prose the user wrote; the /goal objective that the model has to type is neither cleaned nor cut in the deny reason, and the guard compares the objectives in their cleaned form (see `pre-tool-enforcer.mjs`). The tool, error text and git lines of the compaction registry describe past calls.

The hooks share one loader, `scripts/lib/context-text-loader.mjs`, which imports the module only when the switch is on and returns `null` on a failed import (the text is then written unchanged).

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_CONTEXT_TEXT_SANITIZE` | (unset) | `1` or `true` enables the cleaning in the hooks listed above. Any other value leaves the messages unchanged. If the module cannot be loaded, the text is written uncleaned (fail-open). |

### Tool result masking (`post-tool-verifier.mjs`)

Set `OMC_REDACT_TOOL_OUTPUT` to `1` to have the PostToolUse hook mask credential patterns in the result the model sees. The hook answers with `hookSpecificOutput.updatedToolOutput`, which replaces the tool result. Without the variable the hook answers as before.

- The masking uses the narrow profile `maskHighConfidenceSecrets` (`scripts/lib/jev-mask.mjs`): private key blocks, credentials in URLs, `Authorization` and `Cookie` headers, bearer tokens, password flags in commands, token prefixes (`sk-`, `ghp_` and related), AWS access key ids, JWTs and environment assignments whose upper case name holds `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `CREDENTIAL`. Ordinary text, a commit hash, a UUID and a line such as `const maxTokens = 4096` are not changed.
- The result keeps its shape: a string stays a string, an array an array, an object keeps its keys and their types. For an MCP tool (`mcp__` name) whose result is an object with a `content` array, the replacement is the masked `content` array.
- The data of an image (`type: "image"`) and every string of an object flagged `isImage: true` are not masked.
- The masking of one result has a time budget of 3 seconds. A part that is not scanned in time is replaced by `[output withheld: not scanned]`, and the hook writes a row to `state/tool-output-redact/redact.jsonl` in the OMC state directory (tool name, size, reason `budget`). The log holds names, sizes and reasons, never the text. There is no size limit: a result is scanned until the budget is spent. A tool whose replacement the host rejects is listed in `NO_REPLACE` (`scripts/lib/tool-output-redact.mjs`); its result is never replaced, and a credential found in it gives the message the notice `[REDACT] <tool> output contains a credential pattern and could not be masked`.
- The message the hook writes is masked with the same profile. If masking fails, the result is kept as it is and the message gets `[REDACT] masking failed`.
- The hook reads the original result for its own checks (for example the write failure detection), never the masked one.
- Known effect on editing: after a `Read` of a file that holds a secret, the model sees the masked text. An `Edit` whose `old_string` copies that text with the mask does not match the file. The host's telemetry still records the original input and output; the plugin does not change that.
- When the host stores a large result (over 30 000 characters) in a file and gives the model a reference to it, the hook masks the text it receives, not that file. This is the expected behaviour; the probe (`OMC_PROBE_TOOL_RESPONSE`) is the way to confirm it on a live session.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_REDACT_TOOL_OUTPUT` | (unset, off) | `1` masks credential patterns in tool results and in the hook message, as described above. Any other value leaves the results unchanged. |
| `OMC_PROBE_TOOL_RESPONSE` | (unset, off) | Set to a file path to have the PostToolUse hook append one JSON line per call to that file: the tool name, the keys of the tool input and the shape of the result (keys and types, and for a string its length and a masked sample of at most 200 characters). At most 20 lines are written per tool. A write error never changes the hook's answer. Used to record which tool results the host accepts as a replacement. |

### Tool result compression (`post-tool-verifier.mjs`)

Set `OMC_COMPRESS_OUTPUT` to `1` to have the PostToolUse hook cut a long tool result before the model sees it, or to `shadow` to only count the savings. Without the variable the hook answers as before.

- The steps per call: masking (as above), then for a Bash command with a filter, the filter of `scripts/lib/command-filters/index.mjs`; then the cut of `scripts/lib/tool-output-compress.mjs`: a log, a search result or a diff keeps its first and last lines and the error and summary lines with their neighbours; a JSON result is a table (a marker names its original), minified text or a cut of items. A result that saves less than 20% and less than 1 KiB is left as it is, and so is a result above 2 MiB. A cut that runs past 2 seconds is left as it is; the check comes after the work and before an original is written.
- The filters choose by the command text: `git status`, `git log`, `git diff`, `git show`, `gh pr view`, `gh pr checks`, `cargo test|build|check|clippy`, `jest`, `vitest`, `go test`, `npm|pnpm install`, `pytest`, `docker ps`, `docker images`, `kubectl get`, `make`, `find`, `ls -l`. A compound or piped command (`|`, `&&`, `;`, redirections, `$(`) and a command that starts with `rtk ` get no filter. A filter result is used when it saves at least 1 KiB and 20%; its saving row names the filter in `rule`, and the stored original is the same as for the generic cut. A filter runs on a result of up to 4 MiB.
- Default tool: `Bash`, and only its `stdout` is cut. `WebFetch`, `Grep` and `Glob` are cut only when `OMC_COMPRESS_TOOLS` names them, and then only a string result; the shape of their results is not verified. `OMC_COMPRESS_TOOLS` adds tool names (comma-separated); an `mcp__` tool is cut only when it is named there. `Read`, `Edit`, `Write` and `NotebookEdit` are never cut.
- `1`: the masked original is stored under `<state root>/state/compress/<session>/<sha12>.txt`, and the cut text ends with the marker `[omc-compressed: <before>→<after> B, kind=<kind>, original: <path>]`. The hook answers with `hookSpecificOutput.updatedToolOutput`, which replaces the tool result. A JSON result that is cut by items carries its marker and its original itself. A result that already carries the marker is never cut again.
- `shadow`: nothing is replaced and nothing is stored. The savings are counted and logged, with the size the `1` mode writes (the original is named, not written).
- The text is masked before it is cut and stored, also when `OMC_REDACT_TOOL_OUTPUT` is unset: the stored original and the replacement must not hold credentials.
- Savings log: `<state root>/state/compress/savings.jsonl`, one JSON line per compressed call with `ts`, `session`, `agent`, `tool`, `kind`, `rule`, `before`, `after` and `shadow` (sizes in bytes). The log holds names and sizes, never the text. A row is appended without a lock. Once a day (or when `savings.jsonl.pruned` is missing) the log is pruned: rows older than 30 days are dropped, and so are the stored originals of sessions whose directory has not been written for 30 days. A row written during a prune can be lost. `rule` is `null` until the command filters and rule files name the rule that cut the result.
- `omc compress stats [--since today|1d..30d] [--by tool|kind|rule|agent] [--json]` totals the log for the window (default 7 days) and groups it on request. `omc compress simulate <file> [--tool <name>] [--json]` runs the cut on a file (Bash by default) and prints its kind and sizes; it writes nothing. A percentage is the byte ratio of the tool results; tokens are bytes / 4 and approximate, and the saving on the bill is smaller.
- Fail-open: a failure to store the original or any exception in the cut leaves the result as it was. The message of the hook is still written.
- The host must accept a replacement of the result for each tool. Bash is the tool whose shape is documented and the only default tool; for WebFetch, Grep and Glob the shape probe (`OMC_PROBE_TOOL_RESPONSE`) has to confirm the shape on a live session before they are added by default.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_COMPRESS_OUTPUT` | (unset, off) | `1` replaces the cut results as described above; `shadow` only writes the savings log. Any other value leaves the results unchanged. |
| `OMC_COMPRESS_TOOLS` | (unset) | Comma-separated tool names cut in addition to the default tools (`mcp__` tools only by this list). |
| `OMC_OUTPUT_INDEX` | (unset, off) | `1` indexes the original of each cut result in the `output` index (7 days) and names its `sha` in the marker as `output_fetch {sha: <sha12>}`; the tools `output_search` and `output_fetch` read it (see [Output Index](TOOLS.md#output-index)). A JSON result is indexed, but its marker names no sha. |

### Read skeleton (`read-budget-preflight.mjs`)

Set `OMC_READ_SKELETON` to `1` to have a full `Read` of a large source file (over the read budget, without `offset` or `limit`) return the file's skeleton instead of the budget warning or denial. The skeleton is the same file with every function, method or Python `def` body longer than five lines replaced by a marker. The marker gives the original line range and the `Read` `offset` and `limit` that show the body. Imports and signatures stay; line numbers in the markers refer to the original file.

- The skeleton is written to `<state root>/state/skeleton/<sha12>.<ext>` and the `Read` is redirected to it with `updatedInput.file_path`. It is a view: `Edit` still needs the original file.
- Covered extensions: `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`. A file with nothing to elide, a file in another language, and a bare `cat` through `Bash` keep the budget gate.
- The skeleton is used only when it parses with as many error nodes as the original. The parser is the `@ast-grep/napi` package; without it the budget gate applies.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_READ_SKELETON` | (unset, off) | `1` redirects a full `Read` of a large source file to its skeleton, as described above. Any other value keeps the read budget gate. |

## Grep context hook (`post-tool-grep-context.mjs`)

A PostToolUse hook on Bash and Grep results. For each search hit it adds the function, method or class that holds the line as extra context. The tool output itself is not changed. A grep line without a line number adds nothing.

- Switch: `OMC_GREP_CONTEXT=1` turns the hook on. Default off: without it no child process is started for these calls.
- `OMC_GREP_GRAPH=1` adds the callers and callees of those symbols from the CodeGraph index, under the context switch. Default off. The graph is dropped for a file newer than the `.codegraph` index, and when the index or the `codegraph` CLI is missing.
- Repeat rule: the same search within 10 minutes of an annotated one adds nothing, so a model that repeats it gets the raw result.
- Requirements: the built `dist/` (`npm run build`) and `@ast-grep/napi`. Without them the hook adds nothing.
- Budget: the annotation has 2500 ms of the hook's 5 s limit.
- State: `last.json` and one file per session, in `omc-grep-context-<uid>` under the OS temp directory. The directory is private to the user (mode 0700); files older than a day are removed.
- `omc doctor grep-context` reports the two switches, whether CodeGraph runs, the index age and the status of the last search.

## Private tags (`OMC_PRIVATE_TAGS`)

Set `OMC_PRIVATE_TAGS=1` to remove text wrapped in `<private>...</private>` before OMC stores or sends text it captured automatically. Tags are case-insensitive, may span lines and may nest. An opening tag without a closing one removes the rest of the text; a closing tag without an opening one stays. Without the variable these captures keep the text, with one exception: the project memory learner skips environment hints from any Bash result that contains an opening private tag, with or without the variable.

With the variable, the filter covers the prompt that the mode state files keep (`keyword-detector`), the project memory (tool paths, tool output and user directives), the session audit bundle and the autonomous memory extraction. Without it, the session audit bundle and the autonomous memory extraction keep the text, so the screen text that `skills/screenpipe/scripts/screenpipe.mjs` prints reaches them. The project memory learner (`src/hooks/project-memory/learner.ts`) skips a whole Bash result that holds a private block, with or without the variable; it does not cut the block out. Explicit saves (`remember`, the notepad and custom notes) are not filtered. The filter does not touch the Claude Code transcript on disk, which keeps the full text; it only affects the copies that OMC writes.

## Observations (`OMC_OBSERVATIONS`)

Set `OMC_OBSERVATIONS=1` to record what the tools did and turn it into observations of the project. Nothing is recorded without it.

- `observation-capture.mjs` (PostToolUse) stores one compact row per tool call in `<omcRoot>/state/observations/events.db`: the tool, the paths, the command cut to 300 characters, the exit code when the tool response carries one (a Bash response does not; a failed Bash call reaches PostToolUseFailure, which is not captured), and the last 300 characters of the result text (the stdout and stderr of a Bash call, or the text blocks of a response). Private blocks are removed and credentials are masked first. A session in off-record mode records nothing. The hook never blocks the call.
- `observer.mjs` runs detached from SessionEnd and from SessionStart (for the sessions before the current one). It sends batches of 20 calls to one model call each (no tools, no session history kept) and stores the observations and a summary, stamped with the time of their last event. A summary is kept only when one of its fields has text. A project has one observer at a time (a lease of 10 minutes, renewed before each model call). Processed events are removed after seven days. The events of an off-record session are removed.
- `memory-bridge-pretool.mjs` (PreToolUse) adds the observation index to a call that reads Claude Code's native memory folder (under `CLAUDE_CONFIG_DIR`, or `~/.claude`) or calls another server's memory tool. OMC's own memory tools are left out.
- SessionStart adds an `[OBSERVATION INDEX]` block with the 30 newest observations, at most 2000 bytes, inside the untrusted content envelope.
- `omc memory corpus build|list|prime|query|rebuild|reprime` answers questions from filtered sets of observations (the knowledge agent skill).

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_OBSERVATIONS` | (unset, off) | `1` turns the capture, the observer, the index, the memory bridge and the corpus commands on. Any other value leaves them off. |
| `OMC_OBSERVER_MAX_CALLS` | `10` | Model calls the observer may make for one session. Events beyond the limit are dropped from the queue, since no call would process them. |
| `OMC_MEMORY_WATCH_ROOTS` | (unset) | Comma-separated absolute folders whose reads and listings get the observation index in the memory bridge, in addition to Claude Code's native memory folders. |

The observer needs `better-sqlite3`; without it the capture does nothing, and `omc memory corpus` prints the remedy `npm rebuild better-sqlite3`.

### Observation timeline in the read gate (`read-gate-history.mjs`)

Set `OMC_READ_GATE_HISTORY=1` (with `OMC_OBSERVATIONS=1`) to show the observations of a file in the read gate. An observation belongs to a file when its `files` list names the file's realpath. The timeline lists up to 15 observations, newest first, with the time, type, title and mem id of each, and names `mem_get` to read them whole. `mem_get` is in the opt-in `mem` group, so `OMC_ENABLE_TOOLS=mem` must be set for the pointer to work.

- A full `Read` of an oversized file (no `offset` or `limit`) gets the timeline in its warning and in its denial, at most 2000 bytes. With `OMC_READ_SKELETON=1` the skeleton redirect carries it instead.
- A full `Read` of a file of 8 KB or more, below the budget, gets the timeline once per file and session as context, at most 1400 bytes. Reads with `offset` or `limit` and subagent reads get nothing.
- The timeline is left out when the file changed after its newest observation, when the observation store is missing, or when the lookup takes more than 300 ms.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_READ_GATE_HISTORY` | (unset, off) | `1` adds the observation timeline to the read gate, as described above; it needs `OMC_OBSERVATIONS=1`. Any other value leaves the gate as before. |

## Magic Keywords

Magic keywords automatically activate OMC skills or execution modes when specific words or patterns are detected in the user's natural language prompt. No slash command is needed — include a keyword in your prompt and the feature activates automatically.

### How keyword-detector Works

`keyword-detector.mjs` runs on the UserPromptSubmit event.

1. Receives the user prompt and sanitizes it
2. Removes code blocks, XML tags, URLs, and file paths to prevent false positives
3. Matches keyword patterns against the sanitized text
4. Resolves conflicts, then injects the skill invocation instruction

**Safety measures:**

- **Sanitization**: Keywords inside code blocks, within URLs, or in file paths are ignored
- **Team worker protection**: Disabled when the `OMC_TEAM_WORKER` environment variable is set (prevents infinite spawning)
- **Disable**: Set `DISABLE_OMC=1` or `OMC_SKIP_HOOKS=keyword-detector`

### Execution Mode Keywords

These keywords invoke a skill and create a state file.

| Keyword | Skill | Description |
|---------|-------|-------------|
| `cancelomc`, `stopomc` | cancel | Cancels all active modes |
| `ralph: <task>` | ralph | Persistent execution until verification completes |
| `autopilot`, `build me`, `I want a`, `auto-pilot`, `full auto`, `fullsend` | autopilot | Fully autonomous execution |
| `ralplan` | ralplan | Consensus-based iterative planning |
| `deep interview`, `ouroboros` | deep-interview | Socratic deep interview |

The Latin aliases `autopilot`, `auto-pilot`, `full auto` and `fullsend` start autopilot only as an explicit command, like `ralph` and `ralplan`. The grammar is small: (1) a sentence that ends in `?` or starts with a question or auxiliary word (`did`, `does`, `is`, `can`, `what`, `how`, ...) never starts it (`Did autopilot run the tests?`), except the request `can/could/would/will you ...`; (2) a negation (`don't`, `can't`, `never`, `without`, also around a quoted alias) or a reference label line (`Docs: ...`) never starts it; (3) the alias starts it as the first word of a command, followed by nothing, by a command verb from a closed list (also the hyphenated `re-run`, `re-test`, `double-check`, `cross-check`, ...) or by `:` plus such a verb (`autopilot fix the parser`, `autopilot: build a todo CLI`); an alias that opens the whole prompt starts it with any continuation that is not a status line, or after an activation phrase: `use`, `run`, `start`, `turn on`, `switch to`, `go with`, also after `please`, `let's`, `I want`, with an optional `the`/`a`/`my`/`our`/`your` (`use my autopilot`), or `turn autopilot on`. A status line (`autopilot run failed on step 3`, `autopilot: currently idle`) is not a command. A namespaced or `$`/`!`/slash-prefixed command (`/oh-my-claudecode:autopilot`) always starts it. For `full auto` and `fullsend` only an activation phrase, a line-leading command verb or `:` plus a verb count. Any other sentence that passes (1) and (2) and is not a status line keeps the generic activation-verb check (an activation verb elsewhere in the clause: `Run in autopilot mode`, `fix issue with autopilot in parser module`). A command that opens its line with a command verb is judged on its own line, so a help question on an earlier line does not veto it. A line with a non-ASCII letter is not judged by the English grammar and keeps the generic check; other phrasings (an open verb list such as `autopilot solve this issue` on a later line) are out of scope.

### AI Slop Cleanup Keywords

Supports two pattern types:

**Explicit patterns** (activate on their own):

- `ai-slop`, `anti-slop`, `deslop`, `de-slop`

**Combination patterns** (activate when an action keyword is combined with a smell keyword):

| Action Keywords | Smell Keywords |
|----------------|----------------|
| `cleanup`, `refactor`, `simplify`, `dedupe`, `prune` | `slop`, `duplicate`, `dead code`, `unused code`, `over-abstraction`, `wrapper layers`, `needless abstractions`, `ai-generated`, `tech debt` |

Example: "cleanup the duplicate code" → activates the ai-slop-cleaner skill.

### Agent Shortcut Keywords

Activate agents with natural language instead of slash commands.

| Keyword | Effect | Behavior |
|---------|--------|----------|
| `tdd`, `test first`, `red green` | TDD mode | Enforces test-first writing |
| `code review`, `review code` | Code review mode | Runs comprehensive code review |
| `security review`, `review security` | Security review mode | Runs security-focused review |

These keywords inject an inline mode message rather than invoking a skill.

### Reasoning Enhancement Keywords

| Keyword | Effect |
|---------|--------|
| `deepsearch`, `search the codebase`, `find in codebase` | Activates codebase-focused search mode |
| `deep-analyze`, `deepanalyze` | Activates deep analysis mode |

### Localized Triggers (Korean / Japanese)

`keyword-detector.mjs` also recognizes Korean and Japanese aliases for these keywords (e.g. `랄프` / `ラルフ` → ralph, `코드 리뷰` / `コード レビュー` → code-review, `딥 분석` / `ディープ アナライズ` → analyze). Because Korean and Japanese have no ASCII word boundary, these aliases match by substring, so a localized alias inside a longer noun phrase still routes (e.g. `コードレビュー記事を要約して` → code-review).

See [REFERENCE.md → Magic Keywords → Localized triggers](./REFERENCE.md#magic-keywords) for the full alias table and routing-behavior details (reviewer-suffix guard, informational suppression including `違いを教えて`/`何が違う` difference questions).

### Priority and Conflict Resolution

When multiple keywords are detected simultaneously, they resolve by the following priority:

```
cancel  (highest priority, exclusive)
  → ralph
    → autopilot
      → ralplan
        → deep-interview
          → ai-slop-cleaner
            → tdd
              → code-review
                → security-review
                  → deepsearch
                    → analyze
```

`cancel` is exclusive — it ignores all other matches and only runs the cancel action. All other keywords can be matched together and are processed in priority order.

### Usage Examples

```bash
# In Claude Code:

# Autonomous execution
autopilot: implement user authentication with OAuth

# Parallel execution
/oh-my-claudecode:team 3:executor "write all tests for this module"

# Persistent execution
ralph refactor this authentication module

# TDD
implement password validation with tdd

# Code review
code review the recent changes

# Cancel
stopomc
```

### Note on the `team` Keyword

`team` is not auto-detected. It must be invoked explicitly via the `/oh-my-claudecode:team` slash command to prevent infinite spawning.

```
/oh-my-claudecode:team 3:executor "build a fullstack todo app"
```

---

## Provider Worker-Panel Quota Wait

The rate-limit-wait daemon can wait out a provider quota error shown on an `omc team` worker pane instead of leaving the task stopped. It is opt-in: with `OMC_PANEL_QUOTA_WAIT` unset or not `1`, the daemon reads nothing, sends no keys and writes no state.

Once per daemon poll, a team pane (its session name starts with `OMC_PANEL_SESSION_PREFIX`) whose last 15 lines show an API error line with a code from `OMC_PANEL_QUOTA_WAIT_CODES` waits until the reset of the 5 h window plus `OMC_PANEL_QUOTA_WAIT_MARGIN_S` seconds. Then a fresh capture must still show the error, and the pane gets one `continue` keystroke. A code from `OMC_PANEL_QUOTA_END_CODES`, a reset beyond the window, an exhausted weekly limit, or more than `OMC_PANEL_QUOTA_WAIT_MAX` waits ends the wait of that pane with class `quota`, and no key is sent. The reset date goes to the daemon log and to `OMC_PANEL_QUOTA_JOURNAL` when that is set. The fields of the provider reading that decide a resume are checked once, when the reading is taken: a limit whose unit is not an integer, or whose percentage or reset time is not a number (a unit sent as the text `"6"`, for example), makes the whole reading unusable, so no wait starts and no key is sent.

Before the keystroke the pass checks the pane again, on the fresh capture: the error must still be on the screen, the code must not have turned into one from `OMC_PANEL_QUOTA_END_CODES` (the latest error in the last 15 lines decides), an `OMC_PANEL_WRAPPER_OWNS_RE` line must not be on the screen, the provider must still run in the pane, and it must be the program that held the pane's terminal when the wait began (its foreground process group and the start time of that group's leader, read with `ps`; another program that took the pane after the provider exited gets no key; where the program cannot be told when the error is first seen, no wait is started, and the pane is looked at again on the next pass, and a saved wait that has no recorded program is dropped and detected again; a wait whose program cannot be told at the reset is tried again on the next pass; the start time of the group leader is read with a fixed timezone and locale (`TZ=UTC`, `LC_ALL=C`), so a daemon restarted under another environment reads the same text for the same process; a start time that `ps` cannot read, for example after a timeout, counts as not told, while a leader that has exited, which `ps` reports as no such process, leaves the group id alone; a wait whose program lost only its group leader that way keeps its wait and gets its key, because a group id is not reused while a member lives, whereas the same group id with another start time, or another group id, is another program and gets no key) (a dead pane, or a shell at its own prompt, means it exited and no key is typed into the shell; a provider that a wrapper script runs under the shell counts as running, because the terminal's foreground process group, read with `ps`, is not the shell's own). A capture or a provider state that cannot be read leaves the wait in place for the next poll. A tmux pane list that cannot be read leaves every saved wait in place and scans nothing. Limit: a wait is bound to the program that holds the pane terminal when the error is first seen, not to a proof that it is the worker's provider, because the launch receipt of a worker is kept in the team's own state and the daemon does not know which working directories hold teams. When the provider had already exited before the daemon first saw the error, and a program that is not a shell runs in the pane with the error still in its scrollback, the wait is bound to that program and its key goes there at the reset; the error must still be on the screen then, and `OMC_PANEL_WRAPPER_OWNS_RE` leaves such a pane alone. A pane is identified by its tmux pane id, so moving it to another window keeps its wait. The wait is also bound to the run of the tmux server that listed the pane (its pid and start time, saved with the wait): after a server restart the same pane id can name an unrelated worker, which then gets no key from the old wait and is detected anew. A listing that carries no server value is treated as unreadable. A state file that exists but cannot be read or recognised stops the pass before anything is scanned or sent and is left as it is (the log names the file); only a missing file starts an empty state. A pass has one time limit (`OMC_PANEL_QUOTA_PASS_LIMIT_S`), shared by every pane. Panes that already wait are handled before new detections, unless the previous pass ran out of time (see below). A wait whose reset has not come needs no capture and no time, a pane resumed a moment ago is not captured while the old error text can still be on its screen, and a due wait is captured once, right before its key. A pass that runs out of time starts the next one after the last pane it worked on (wrapping to the first, so that pass may reach a new detection before a wait), for waiting panes and new detections alike: a pane that used up the time, for example by a slow capture, goes to the end of the next pass, and a pane that was not reached goes to its start, so no pane keeps another from being reached. A tmux call is not cut short, so a pass can end later than the limit by one call.

The pass looks at the default tmux server, at the server the daemon was started from (the socket in its `TMUX` variable, which the daemon child keeps), and at the private endpoints that `omc team` creates (sockets named `o-<...>.sock` in the private socket directory, owned by the daemon's user); a server reached by two of these is listed once, and a pane of a private endpoint is kept apart from a pane with the same id on another server. A server that is certainly not running (`no server running`, or a missing or refused socket) adds no panes; any other failure to reach a server, or to read the socket directory, makes the whole inventory unreadable, so the saved waits and resume intents are kept. Every capture, provider check and key is run under a condition that the tmux server evaluates itself, in the same step: the server's pid and start time must still be the ones that listed the pane. A server that restarted at the same endpoint and reused the pane id is refused (nothing is read, no key is typed) and the saved wait is dropped at the next listing. The session prefix decides which panes are inspected and sent to, not which saved waits are kept: a live pane that leaves the prefix keeps its wait and its delivery guard. The daemon child keeps `TMUX_TMPDIR`, so a custom default socket directory is found. Limit: a team that runs inside a non-default tmux server is found only when the daemon was started from that server (or the socket has the private name above); the endpoints saved in the team records are not read, because the daemon does not know which working directories hold teams. Start the daemon from the team's tmux server, or use the default server, for such a team.

A continue keystroke cannot be taken back, so the pass saves its intent to the state file first (the pane is `resuming`) and sends the key after that. If the intent cannot be saved, no key is sent and the wait stays for the next poll. If the daemon stops after the intent was saved, whether before or after the key, the next pass finds the `resuming` pane and sends no second key: it marks the pane `resumed` and writes `resume-unconfirmed` to the log and the journal, because it cannot tell whether the first key arrived. The key has three outcomes. Delivered: the pane is `resumed`. Not attempted (tmux exits non-zero, does not start, or the pane id is not usable): the pane goes back to waiting and the next pass sends the key again. Unconfirmed (the text was typed and its Enter failed or timed out, or the text call timed out or was killed): the text may sit in the pane's input line, so no second key is ever sent; the pane is marked `resumed` with `unconfirmed`, `resume-unconfirmed` goes to the log and the journal, and no key goes to that pane while the quota error is still on its screen, however the tail of the screen changes. The hold ends when the error is gone from the screen or the pane no longer exists; a pane that stays on the error needs a manual look. A code from `OMC_PANEL_QUOTA_END_CODES` ends the wait in the pass that sees it, even when the provider reading is slow or fails; the reset date is then logged as unknown. Once a resumed or ended pane shows a screen without a quota error, the next quota error counts as a new event even when it renders the same lines as the last one.

The daemon does not change the state of a team task: a task claimed by a pane whose wait ended stays as the team runtime has it, and the log and the journal are where the end is recorded.

| Variable | Default | Meaning |
|----------|---------|---------|
| `OMC_PANEL_QUOTA_WAIT` | (unset) | `1` switches the panel quota wait on. Any other value leaves it off. |
| `OMC_PANEL_QUOTA_WAIT_CODES` | (unset) | Comma-separated error codes that wait for the reset. Unset: no code is detected. |
| `OMC_PANEL_QUOTA_END_CODES` | (unset) | Comma-separated error codes that never resume the pane. |
| `OMC_PANEL_QUOTA_READ_URL` | (unset) | Endpoint of the provider reading. `https`, or `http` on a loopback host. Unset: no reading, so no wait. |
| `OMC_PANEL_QUOTA_KEY_FILE` | (unset) | File holding the API key for the reading. The key is never read from the environment and never logged. |
| `OMC_PANEL_QUOTA_WAIT_MAX` | `3` | Waits per pane before its wait ends with class `quota`. |
| `OMC_PANEL_QUOTA_WAIT_MARGIN_S` | `120` | Seconds after the reset before the continue keystroke. |
| `OMC_PANEL_QUOTA_PASS_LIMIT_S` | `30` | Time limit of one pass, in seconds. Zero, negative and non-numeric values fall back to `30`. |
| `OMC_PANEL_QUOTA_WEEK_UNIT` | `6` | Unit code of the weekly limit in the provider reading. An exhausted limit with this unit never waits: the wait ends with class `quota`. Negative, fractional and non-numeric values fall back to `6`. |
| `OMC_PANEL_SESSION_PREFIX` | `omc-` | Only sessions with this prefix are inspected. |
| `OMC_PANEL_WRAPPER_OWNS_RE` | (unset) | Panes whose last lines match this pattern are left alone, for a wrapper that runs its own wait. |
| `OMC_PANEL_QUOTA_STATE` | `provider-quota-panels.json` in the daemon state directory | State file of the panels. |
| `OMC_PANEL_QUOTA_JOURNAL` | (unset) | Optional JSON Lines journal of the decisions. |

Example preset for Z.ai: `OMC_PANEL_QUOTA_WAIT_CODES=1308`, `OMC_PANEL_QUOTA_END_CODES=1310`, `OMC_PANEL_QUOTA_READ_URL=https://api.z.ai/api/monitor/usage/quota/limit`, with the key in the file named by `OMC_PANEL_QUOTA_KEY_FILE`.

## Jev Judgment Points

The Jev service reference (configuration, judgment points, shadow and active modes, logs, and examples) is in [JEV.md](JEV.md). The tool-loop warning and delivery guard checks below are hook behavior and stay here.

### Tool-loop warning, StopFailure record, breaker low scope, delivery guard checks, account probe

Five opt-in additions around the Jev hooks; each is off unless its variable is set, and each leaves the existing behavior unchanged while off. The three agent-pool hooks registered in `hooks/hooks.json` (`SubagentStart`, `SubagentStop`, `PostToolUseFailure`) are registered unconditionally: with their variable unset each still starts one node process for every matching event, reads the event, does nothing (no file is read or written for the pool) and exits at once; each prints only the generic hook output `{"continue":true,"suppressOutput":true}`. These events are rare, so the cost while the switches are off is that process start; the behavior does not change. `tool-loop-warning.mjs` is not registered by default (see below).

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_JEV_LOOP_WARNING` | (unset) | Set to `1` to turn on the `tool-loop-warning.mjs` PostToolUse hook; it has an effect only once the script is registered (see [Registering the tool-loop warning](#registering-the-tool-loop-warning)). It adds a warning to the context (never blocks) when the same tool call with the same result repeats in a row (every 3rd time by default), or when a cycle of 2 to 6 different calls repeats 3 times. The Agent and Task tools, polling (`sleep`, `gh run watch`, `tail -f`, `git status`) and status tools are not counted. It keeps only digests and tool names, never call or result content. |
| `OMC_JEV_LOOP_WARNING_THRESHOLD` | `3` | Repeat threshold; zero or negative turns the repeat warning off. |
| `OMC_JEV_LOOP_WARNING_WINDOW` | `64` | Number of recent call signatures kept per context for cycle detection. |
| `OMC_JEV_LOOP_WARNING_CYCLE_REPEATS` | `3` | Full repeats of a pattern that make a cycle; zero or negative turns cycle detection off. |
| `OMC_JEV_LOOP_WARNING_STATE_DAYS` | `2` | Age in days after which a state file in `OMC_JEV_LOOP_WARNING_STATE_DIR` is swept (every 100th call; the session state files are not swept). |
| `OMC_JEV_LOOP_WARNING_MCP_SUFFIXES` | `__state_list_active,__state_get_status,__state_read` | Comma-separated name suffixes of MCP tools treated as status polling. |
| `OMC_JEV_LOOP_WARNING_STATE_DIR` | (unset) | Directory for the state files, named by the digest of the context, instead of the session state path; the warnings journal `tool-loop-warnings.jsonl` sits in its parent (with the variable unset, in `~/.omc/state`). Unset, each context's state is `<state root>/state/sessions/<session>/tool-loop-<main or agent id>.json`, resolved by the canonical session path helper like the other session files, and stays in the session directory (it is not swept); a session id the helper does not accept has no state (the hook passes and writes an error row). |
| `OMC_JEV_STOP_FAILURE` | (unset) | Set to `1` to make `scripts/stop-failure-record.mjs` record the error code and class of a session's last API failure (an `error.json` in the session's state directory, `<state root>/state/sessions/<session>/error.json` from the canonical session path helper, and a line in `errors.jsonl`). `StopFailure` is registered in `hooks/hooks.json`, where it runs `accounts-notice.mjs` (see the accounts-notice section). The script `stop-failure-record.mjs` is **not registered** by default: register it yourself under `StopFailure` only if you want this record; it then runs next to the plugin's `StopFailure` hook. |
| `OMC_JEV_STOP_FAILURE_DIR` | (unset) | Directory for both records, the files `<session>.error.json` and `errors.jsonl`, instead of the session state path and the Jev log directory. |
| `OMC_JEV_STOP_FAILURE_MAX_B` | `1048576` | Size at which `errors.jsonl` is rotated to `errors.jsonl.1`. |
| `OMC_JEV_BREAKER_TIMEOUT_LOW` | (unset) | Set to `1` (with `OMC_JEV_BREAKER=1`) to count requests without a response by the priority of their point: three within a minute of medium- or high-priority points hold back every point as before, three within a minute of any points hold back only the low-priority points (the breaker file then carries `scope: "low"`), every opening of the breaker is logged as a file in `<breaker dir>/openings/`, and the one-time outage notice is shown for a no-response outage only when it holds back every point and lasts more than 10 minutes (an outage of low-priority points only never shows it). |
| `OMC_JEV_GUARD_EFFORT` | (unset) | With `OMC_JEV_GUARD=1`: the daily delivery check compares the effort as well as the model; calls of a named agent (a team member) are counted apart because the effort may not reach them. |
| `OMC_JEV_GUARD_USE_MARKER` | (unset) | With `OMC_JEV_GUARD=1`: the daily delivery check leaves out the decisions of calls with a `use` marker (rows of `applied.jsonl` whose applied model or effort has source `marker`). With the variable set, a call whose `use` marker applied (`OMC_JEV_MODEL_ROUTING_MARKER=1`) also writes such a row to `applied.jsonl` (needs `OMC_JEV_APPLIED_LOG=1`; the row carries the call's `tool_use_id` with `OMC_JEV_LOG_CONTEXT=1`). |
| `OMC_JEV_GUARD_TIMEOUTS_ALARM` | (unset) | With `OMC_JEV_GUARD=1`: the daily check counts the breaker openings caused by missing responses over the last 24 hours (`<breaker dir>/openings/`, written with `OMC_JEV_BREAKER_TIMEOUT_LOW=1`) and the minutes they held requests back, and the next prompt shows an alarm above 20 openings or above 60 minutes. |
| `OMC_JEV_GUARD_BLIND_ALARM` | (unset) | With `OMC_JEV_GUARD=1`: the daily check also counts the decisions for which no agent `meta.json` was found (`noMeta` in the daily result), and the next prompt shows an alarm when, of 10 or more decisions in the window, more than half have none (the guard cannot see the agents, so its share says nothing) or none can be evaluated (for example a day of only named calls with `OMC_JEV_GUARD_EFFORT=1`, or only `use` marker calls with `OMC_JEV_GUARD_USE_MARKER=1`). Decisions of `use` marker calls are not counted as missing. |
| `OMC_JEV_GUARD_PROJECT_DIRS` | (unset) | With `OMC_JEV_GUARD=1`: more Claude Code project directories for the daily check to read (transcripts and agent `meta.json`), separated like `PATH`, in addition to `projects` of the Claude config directory. Use it when sessions run with another config directory than the one the check reads. |

`scripts/jev-account-probe.mjs` is a command-line probe, not a hook: it reads the breaker files and the Jev logs (`shadow.jsonl` and `compact.jsonl`, and with `OMC_JEV_LOG_MAX_MB` their rotated archives of the last two days, so a rotation never clears an unresolved alarm) and exits 3 when the account has a payment error (HTTP 402) with no successful answer after it, 0 when it has none, and 2 on a read error (a broken breaker file, a log or log directory that cannot be read; a missing log directory is no log, not an error), and a read error leaves an existing alarm file alone. It writes an alarm file that other tooling can read (`--alarm-file`, default `<breaker dir>/account-alarm.txt`), with `--state-dir`, `--log-dir`, `--json` and `--now` options. It never uses the network.

#### Registering the tool-loop warning

`tool-loop-warning.mjs` is not registered in `hooks/hooks.json`: a registration would start one node process after every tool call of every user, also while `OMC_JEV_LOOP_WARNING` is unset. `OMC_JEV_LOOP_WARNING=1` has an effect only once the script is registered. To use it, register it yourself, for example in the `hooks` section of the user-level `settings.json` (shell-string form, as the settings installer writes its hooks). Replace `<plugin-root>` with the absolute path of the installed plugin:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "node \"<plugin-root>/scripts/run.cjs\" \"<plugin-root>/scripts/tool-loop-warning.mjs\"",
            "timeout": 3
          }
        ]
      }
    ]
  }
}
```

Keep `run.cjs` and the 3 s timeout.

## Graph Run Switches

The graph runtime (`omc graph`) reads these variables. None of them changes behavior unless it is set. `omc graph status <run_id>` prints the derived state of one run as JSON and changes nothing. The state is derived the way the runtime derives it, by one function shared with `omc graph gc`: the journal is replayed with the runtime's own replay (the descriptor parse, the journal parse, the descriptor binding, epochs that never decrease, the envelope and request fingerprints and the scheduler transitions), and `projection.json` is only a status cache that is never trusted for the verdict. `succeeded` when the scheduler success predicate holds after the replay, `in_progress` while an activation is ready (an attempt that was running when the process stopped was never committed, so it is ready again), `failed` when no activation can run and the run did not succeed, for example after a failed step or a denied approval. The report has one row for every activation, not one for each node: a node that a back edge ran again has a row for each run, in the order of the projection, each with its own `activation_id`, state, attempts and last error. `missing` (exit 2) means only that the run directory does not exist. A directory that exists but is not a run the runtime could resume reads as `unreadable` (exit 4): no `descriptor.json`, a descriptor of another run, a partly written last journal line, a gap in the journal numbers, a record of another run or one that fails the replay, or a descriptor with neither a committed record nor the initial snapshot (the runtime refuses such a run, for example when the first save of the snapshot failed). A snapshot that is lost, restored, corrupt or older than the journal (a crash between the two writes) changes nothing: the report comes from the journal. The one exception is a `projection.json` that is a link, a FIFO or another file that is not a regular file: nothing is read through it, so the run reads as `unreadable`. A descriptor with the initial snapshot and no journal reads as `in_progress`, and `omc graph gc` keeps it, although the runtime would refuse to resume it (exit 20): offline it cannot be told from a first step that is still running. The files are read through one open handle on the run directory, so a directory swapped for a link or for another directory while the command runs cannot redirect the reads, and the command reports `unreadable` when the name no longer is the directory it read (where the runtime has no directory-relative file access, the files are read by path with the same check before and after).

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_GRAPH_SIGNAL_CLEANUP` | (unset) | `1` makes `omc graph run` handle SIGINT and SIGTERM: active command nodes get SIGTERM (SIGKILL to their process group after 5 s), the run stops, and the process exits 130 (SIGINT) or 143 (SIGTERM) once no process of those groups is left, or after 10 s at the latest. Any other value keeps the default behavior. |
| `OMC_GRAPH_GC` | (unset) | `1` lets `omc graph gc` delete expired final runs and repair torn journals. Without it the command only reports what it would do. A run is changed only while `omc graph gc` owns it through the same single-writer fence as `omc graph run`; a run that is owned, or a stale lock that is younger than 30 s, is kept. |
| `OMC_GRAPH_RETENTION_DAYS` | `7` | Days a final run is kept by `omc graph gc` (positive integer; `--retention-days` overrides it). |
| `OMC_GRAPH_REPAIR_TORN_WAL` | (unset) | `1` makes `omc graph gc` repair a torn last journal line, as `--repair-torn-wal` does. Writing the repair still needs `OMC_GRAPH_GC=1`. |
| `OMC_GRAPH_RUNS_ROOT` | `.omc/graph-runs` | Runs root of `omc graph gc` when `--runs-root` is not given. The directory must be named `.omc/graph-runs`. |
| `OMC_GRAPH_OUTPUT_ROUTE` | (unset) | `on` lets a succeeded node result that has no route take one from its output. The route is the name after `ROUTE:` or `SCORE:` on the first non-empty line of the result (optional leading spaces, `*` or backticks before the keyword; the name is case-insensitive). An agent node reads its whole answer; a command node reads only the stdout part of its summary, and not when that stdout tail is full (2000 characters), because its head may have been cut. The name must be a `conditional` or `back_edge` edge of that node; otherwise the node keeps no route and the scheduler rejects it with `route_required`. Any other value keeps the default: built-in executors never produce a route. |
| `OMC_GRAPH_WHEN` | (unset) | `1` allows a node to carry `when`, `on_unavailable` and `skip_route`. `when` is a 0/1 condition over `products.<nodeId>.hasEvidence`, `hasSummary` and `hasRoute` (whether that node has produced evidence, a summary or a route; `==`, `!=`, `&&`, `||`, `!`, parentheses; at most 512 characters). The named node must be a strict ancestor of the node that carries the condition, reached by forward edges: a node cannot read its own product, a parallel node's product, or a downstream node's product. A node runs when its condition is 1 and is skipped when it is 0: the skip is a succeeded transition with `output_summary` `skipped: when=0`, `skip_route` and no evidence, and the executor is not called. A condition whose journal cannot be read is `unavailable`, and `on_unavailable` (`run`, the default, or `skip`) decides it. Unset or any other value rejects a descriptor that uses these fields when it is sealed or parsed as a new draft, which includes `omc graph run <descriptorPath>` on the file. Stored runs are read without the switch: `omc graph status` and `omc graph gc` classify a run whose descriptor uses these fields, and the runtime replays it, with the switch unset. The terminal verification node cannot have `when`. |

**Interrupted runs.** A run stopped by a signal (with `OMC_GRAPH_SIGNAL_CLEANUP=1`) leaves its `owner.lock` behind, with the process id of the stopped run. The signal path exits without releasing the lock. A dead owner's lock is taken over only once it is 30 s old (the stale grace period of the single-writer fence), so a rerun with the same run id is refused with exit 19 ("another writer owns this run") until then. Wait 30 s before rerunning the same run id.

**What `omc graph gc` does to a run.** The scan records the identity (device and inode) of every run directory. The removal takes ownership of the run through the fence on that same directory, so a run replaced by a new run with the same id after the scan is refused, and it decides the run again under the lock by the rules of the scan, reading the files through the open directory (a run that was resumed and finished after the scan is fresh again and stays, and so does a run that another process locked and released after the scan, changing nothing: its lock epoch moved); it then moves the directory with one rename to `.moving-<run id>-<time>-<random>` under the runs root, relative to the runs root held open from before the last check (a root swapped for a link cannot redirect the staging, the promotion or the put-back; a resume of that run id from then on starts a new directory), checks that the moved directory is the scanned one, renames it to `.deleted-<run id>-<time>-<random>-<dev>-<ino>`, which ends with the identity of the checked directory, and deletes it. A pass never deletes a `.moving-` name (it lists it as not a run id), so a process that ends between the move and the check leaves a directory for the operator instead of one that the next pass would delete unchecked. A directory left behind by an interrupted removal is deleted by the next pass, unless its lock names a live process or it is not the directory whose identity its name carries: a quarantine name without that identity, or with another directory's, is kept and reported as `quarantine-identity-unverified`, because the name alone does not say that what is under it was checked. One window cannot be closed by name: another process of the same user can replace the directory under its staging name, or an interrupted pass can be killed between the identity check and the final rename; the replacement then carries the checked directory's identity in a name it does not match and is kept for the operator, never deleted. On every platform that has directory-relative operations (Linux, and macOS with the native contained-fs module; the platform is never told by its name) every directory of the tree is opened without following links and its entries are removed relative to that descriptor, so a directory swapped for a symbolic link during the walk is refused; the top directory is opened and finally removed relative to its parent directory, which is held open, so a parent component swapped for a link cannot redirect the removal. On macOS, whose native module has no directory-relative `rmdir`, a run tree that has a subdirectory is refused before anything in it is removed (the run stays under its quarantine name and is reported as failed), and the final `rmdir` of the top directory is by name after the parent is checked to be the one held open; a swapped-in directory is removed there only if it is empty. Where the fence cannot run (Windows, or macOS without the native contained-fs module) removal and repair fail closed and the run stays. A torn journal is repaired under the same ownership, and only when the journal is a regular file with a single name. After ownership is taken every file of the run is reached through the open run directory (the runtime's directory-relative operations, which open without following a link), whose identity is the scanned one: the journal, the torn copy `journal.jsonl.torn-<stamp>` and the directory sync all go through that handle, and the name of the run is checked again before the copy and before the shortened journal is put in place, so a name swapped for a link or for another directory is neither read nor written. The journal is shortened by writing the complete lines through the atomic writer (a new private file in the run directory, renamed over the journal relative to the open directory, with the written file checked to be the one that took the name; while it is published the journal has a second name `journal.jsonl.before-repair-<stamp>`, which is put back over the name when the file that took it is not the one that was written, and removed after a success; a process that ends in between leaves that name, and a later repair of the run is then refused because the journal has two names, until the operator removes it), never by truncating the inode that was checked, so a name added to that inode in the meantime cannot carry the change to another file and a replaced temporary file cannot become the journal. The directory itself can only be renamed by name, so the name is checked right before the move and the moved directory right after it; the moves go through the runs root held open, and a directory that is not the scanned one is put back and nothing is deleted, and when the name was taken again and it cannot be put back it stays under its `.moving-` name, which no pass deletes. The reads that decide the removal under the lock, the age of the run as well as its state, go through the same handle on every platform that has directory-relative operations and are refused when the name no longer leads to the directory that was read; a platform without them takes no ownership, so it makes no such decision. A lock that cannot be released after a repair (the name was swapped) is reported with the result of the repair.

**Signals without the switch.** With `OMC_GRAPH_SIGNAL_CLEANUP` unset, the graph code installs no SIGINT or SIGTERM handler, and a running step is not stopped. The CLI still does not exit on SIGTERM: the LSP client manager (`src/tools/lsp/client.ts`) registers SIGTERM, SIGINT and SIGHUP listeners at startup that stop the language servers and do not exit, so SIGTERM ends neither the run nor its step. The SIGTERM behavior is covered by a test (`command-signal-process.test.ts`, switch off).

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_GRAPH_WAITS` | (unset) | `1` enables `human-ask` nodes: a node that waits for a person's answer without blocking its sibling branches. Descriptors with such a node are refused without it. With `omc graph run --suspend-when-blocked`, a run whose only remaining work is an open question exits 22; rerun it with the same run id to resume. A run interrupted before its first committed step is refused on rerun (exit 20). |

## Scripted Cron and Plan Switches

Both features are off unless their variable is set; the command is not registered otherwise.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_CRON` | (unset) | `1` registers `omc cron`. `omc cron add` writes `OMC_CRON=1` into the scheduled command (crontab line, or the `cmd /c` task on Windows), so the host scheduler runs the job without the switch in its own environment. |
| `OMC_PLANS` | (unset) | `1` registers `omc plans`, which lists saved planner and ultragoal plans and moves them to and from their archive folders. |

## Autopilot Switches

The autopilot validation reads this variable. It changes nothing unless it is set.

| Variable | Default | Description |
|----------|---------|-------------|
| `OMC_AUTOPILOT_NEEDS_FIX_FAILS` | (unset) | `1` makes a `NEEDS_FIX` validation verdict count as a failure: `shouldRetryValidation` asks for another round while rounds remain, and `getIssuesToFix` returns that verdict's issues. Unset, only `REJECTED` counts, as on dev. Retries stay bounded by `maxRounds`. |
