# Provider workers

Provider workers run Claude Code sessions and `omc team` workers against an alternative endpoint that speaks the Anthropic API. The provider is configuration: a profile in `providers.jsonc` names the base URL, the key source, the model identifiers and the limits. Nothing in the tools is tied to one provider. A preset for one provider is in `examples/provider/zai.providers.jsonc` (see the last section).

This page is the reference for the provider tools. Each part of the feature adds its own chapter below.

## Profile file

- Location: `OMC_PROVIDER_PROFILES_FILE` when set, else `$XDG_CONFIG_HOME/claude-omc/providers.jsonc`, else `$HOME/.config/claude-omc/providers.jsonc`.
- Format: JSONC (`//` and `/* */` comments). Top level: `defaultProfile` (optional) and `profiles` (object of named profiles).
- Selection: `OMC_PROVIDER_PROFILE`, else `defaultProfile`, else the only profile in the file. Otherwise the tool exits with code 2.
- Without a profiles file no provider tool changes any session or team. Nothing is created on disk.
- Environment overrides: an `OMC_PROVIDER_*` variable that is set, non-empty and valid wins over the file.

## Profile schema

Every field has a neutral default. Unknown fields are a warning on stderr, not an error. Wrong types or ranges exit with code 2 and name the field.

| Field | Type | Default | Notes |
|---|---|---|---|
| `baseUrl` | URL string | required | Endpoint of the provider: `https`, or `http` for a loopback host (`127.0.0.1`, `localhost`, `[::1]`); any other scheme or an `http` remote host is a validation error (exit 2). |
| `apiKey` | object with exactly one of `file`, `env`, `command` | required | `file`: path (`~` expanded), the file holds only the key. `env`: name of the variable; `provider-team` forwards that variable to the worker panes so that a provider role can read the key, and a worker on a Claude role does not keep it in its environment. `command`: executable run without a shell, 10 s limit. |
| `models.opus`, `models.sonnet` | `{ id, name?, description? }` | `id` required | Identifiers of the large models. |
| `models.haiku` | same | optional | When absent, `sonnet` is used for the haiku tier. |
| `models.default` | `opus`, `sonnet` or `haiku` | `sonnet` | Model of the main session. |
| `shimNames` | string[] | `[]` | Extra shim names next to `claude`. |
| `claudeBinary` | path or null | null | Real `claude` binary. |
| `stateDir` | path | `~/.omc/state/provider/<profile>` | State directory of the profile. |
| `modelIdPrefixes` | string[] | `[]` | Exported as `OMC_PROVIDER_MODEL_PREFIXES`. |
| `contextWindow` | integer | `200000` | Auto-compaction window in tokens. |
| `requestTimeoutMs`, `shellTimeoutMs` | integer | `3000000`, `660000` | Request timeout and shell-tool timeout. |
| `subagentModel` | string or null | null | Model for subagents. |
| `roles` | string[] | `["executor"]` | Roles that run on this provider. A provider task (`provider-task start`) always runs as the fixed role `executor`, so the roles must keep it: without it the start exits 2 before any file is written. |
| `worker.model`, `worker.effort` | alias or id, `low`, `medium`, `high`, `xhigh`, `max` | `sonnet`, `high` | Model and effort of worker roles. |
| `worker.tools` | string[] | `Bash, Read, Edit, Write, Grep, Glob` | Tool list of workers. |
| `worker.maxToolCalls` | integer | `0` | `0` means no limit. |
| `worker.mcp` | `none` or `inherit` | `none` | |
| `worker.disableJev` | boolean | `true` | Sets `OMC_JEV=off` for worker environments. |
| `worker.ruleFile` | path or null | null | Rule text appended to the worker prompt. |
| `launch.disableJevInPrintMode`, `launch.jevWithoutCompaction` | boolean | `false`, `false` | Switches for print-mode sessions. |
| `envPassthrough.names`, `envPassthrough.prefixes` | string[] | `[]`, `[]` | Extra variables passed to executor environments. |
| `limits.maxSessions` | integer | `4` | Concurrent sessions on this profile. |
| `limits.slotWaitMs` | integer | `120000` | Wait for a free session slot. |
| `quota.*` | see below | adapter `none` | Quota gate, configured in its own chapter. |
| `errorCodes.quota`, `errorCodes.throttle` | integer[] | `[]`, `[]` | Provider error codes classified as quota or throttle. |
| `proxy.port`, `proxy.maxConcurrency`, `proxy.idleTimeoutSeconds`, `proxy.clientToken`, `proxy.hostCheck`, `proxy.nonRetryableBodyPatterns` | see proxy chapter | port null, `4`, `0`, `auto`, `true`, `[]` | Local proxy. |
| `proxy.retryMaxAttempts`, `proxy.retryBaseDelayMs`, `proxy.retryMaxDelayMs`, `proxy.retryAfterCapMs`, `proxy.retryJitterMs`, `proxy.maxBufferedBodyBytes`, `proxy.heldBodyCapBytes`, `proxy.connectTimeoutMs`, `proxy.responseHeaderTimeoutMs`, `proxy.stopGraceMs`, `proxy.logMaxBytes` | whole numbers (see the option table of the proxy chapter for the ranges) | `0`, `1000`, `30000`, `120000`, `0`, 64 MiB, 64 KiB, `30000`, `300000`, `2000`, 8 MiB | Tuning of the local proxy. |
| `guard.blockedCommands`, `guard.allowedCommands`, `guard.extraProtectedPatterns`, `guard.extraProtectedPaths` | string[] | `claude`, `claude-code`, `provider-launch`, `provider-worker`, `provider-team`, `provider-task`, `provider-slot-hold`; `provider-advisor`; `[]`; `[]` | Lists of the Bash guard. A blocked name is also matched with a `.cjs` or `.mjs` extension, by path and as the script run through `node` or a shell (`node provider-launch.cjs`); the advisor file is refused unless called by its bare command name. |
| `advisor.claudeBinary`, `advisor.commandName`, `advisor.defaultModel`, `advisor.models`, `advisor.timeoutSeconds`, `advisor.roleFile` | path or null, string, string, string[], integer, path or null | null, `provider-advisor`, `opus`, `["opus","sonnet","fable"]`, `600`, null | Advisor consultation (see the advisor chapter). |
| `advisor.limits.perTask`, `advisor.limits.perGroup`, `advisor.limits.topSlots`, `advisor.limits.queueWaitMs` | integer | `4`, `4`, `2`, `15000` | Consultation limit per task and per group, top-model bucket slots and the wait in its queue. |
| `rescue.mode`, `rescue.threshold`, `rescue.advisorLimit` | `off`, `shadow`, `active`; integers | `off`, `2`, `2` | Rescue hooks. |

Key sources are read only by `provider-key-helper.cjs`, in memory, and are never printed. Error messages name fields, never key values or key file paths.

## Environment variables

One table lists every `OMC_PROVIDER_*` variable that the tools read or set. "Default" is what applies when the variable is unset. "Scope" says which tool reads it and whether the variable is meant for users, set by the tools themselves, or only for tests. An override that is set, non-empty and valid wins over the profile. An override with an invalid value ends the tool with exit code 2; the one exception is the worker wrapper, which drops an invalid value of `OMC_PROVIDER_WORKER_MODEL`, `OMC_PROVIDER_WORKER_EFFORT`, `OMC_PROVIDER_MAX_SESSIONS`, `OMC_PROVIDER_SLOT_WAIT_MS` or `OMC_PROVIDER_MAX_TOOL_CALLS` and loads the profile again, so a role that does not run on the provider is not affected; a provider role is then aborted with exit code 2 and an `aborted-bad-config` event (an invalid tool call limit counts as 0). The advisor is the second exception: a profile that cannot be loaded never blocks a consultation, and the advisor falls back to the defaults of the `advisor` section (a message names the cause on stderr unless the profile is simply missing).

| Variable | Default | Scope |
|---|---|---|
| `OMC_PROVIDER_PROFILES_FILE` | `$XDG_CONFIG_HOME/claude-omc/providers.jsonc`, else `$HOME/.config/claude-omc/providers.jsonc` | All tools: path of the profiles file. |
| `OMC_PROVIDER_PROFILE` | `defaultProfile`, else the only profile | All tools: name of the profile. |
| `OMC_PROVIDER` | unset | Set by the session settings: marker that holds the profile name. It enables the guard and the refusals inside a provider process. |
| `OMC_PROVIDER_SETTINGS_FILE` | unset | Set by the session settings: the `--settings` copy of the session. |
| `OMC_PROVIDER_STATE_DIR` | `stateDir` of the profile | All tools: state directory. Copied into the settings env block for the hooks. |
| `OMC_PROVIDER_PROFILES_FILE` (in the settings env block of a worker) | the profiles file the wrapper loaded | Set by the worker wrapper: the advisor and the rescue hook in the session load the same profile (its advisor models), not only the one at the default path. A path, never a secret. |
| `OMC_PROVIDER_SHIM_DIR` | `<stateDir>/shims`; workers `<stateDir>/shims-worker` | Launcher and worker wrapper: shim directory. |
| `OMC_PROVIDER_ROLES` | `roles` of the profile | Worker wrapper: comma-separated list of roles that run on the provider. `provider-task start` reads the overridden list and refuses a task when it does not include `executor`. |
| `OMC_PROVIDER_WORKER_MODEL`, `OMC_PROVIDER_WORKER_EFFORT` | `worker.model`, `worker.effort` | Worker wrapper: model and effort of provider roles. |
| `OMC_PROVIDER_MAX_TOOL_CALLS` | `worker.maxToolCalls` (`0`) | Worker wrapper and hook: tool call limit of a worker. A single `omc team api` command for a task (`claim-task`, `transition-task-status`, `release-task-claim`, `renew-task-claim`, `send-message`, `read-task`) is neither counted nor denied, so a worker can still report or hand back the task after the limit. |
| `OMC_PROVIDER_MAX_SESSIONS`, `OMC_PROVIDER_SLOT_WAIT_MS` | `limits.maxSessions` (`4`), `limits.slotWaitMs` (`120000`) | Launcher and worker wrapper: session limit and slot wait. |
| `OMC_PROVIDER_POOL_DIR`, `OMC_PROVIDER_STOP_PATTERN` | `quota.pool.dir`, `quota.stopPattern` (none) | Quota guard: pool directory and stop pattern. |
| `OMC_PROVIDER_GUARD` | built from `guard.*` | Set by the settings: JSON configuration of the Bash guard. |
| `OMC_PROVIDER_FILE_ROOT` | `OMC_TEAM_WORKTREE_PATH` | Bash guard and advisor input: base directory of file paths. |
| `OMC_PROVIDER_TASK_ID` | unset | Set for a task team: task key of the hooks (8 hex characters). |
| `OMC_PROVIDER_RESCUE`, `OMC_PROVIDER_RESCUE_THRESHOLD`, `OMC_PROVIDER_RESCUE_ADVISOR_LIMIT` | `rescue.mode` (`off`), `rescue.threshold` (`2`), `rescue.advisorLimit` (`2`) | Rescue hooks. Written to the settings env block of a worker. |
| `OMC_PROVIDER_MODEL_PREFIXES` | `modelIdPrefixes` | Set by the session settings (comma-separated): model prefixes accepted by the model gate. |
| `OMC_ALLOW_LOOPBACK_PROXY_PORT` | unset | Set by the session settings while a local proxy is used. |
| `OMC_PROVIDER_ADVISOR_COMMAND` | `advisor.commandName` (`provider-advisor`) | Set by the worker wrapper: name of the advisor command that the rescue hooks print. |
| `OMC_PROVIDER_ADVISOR_MODEL` | `advisor.defaultModel` (`opus`) | Advisor and rescue hooks: advisor model, one of `advisor.models` (`opus`, `sonnet`, `fable`). Another value is refused with exit code 2. The worker wrapper resolves the value written to the settings env block with the selected profile (its default and its list); the rescue hook and the advisor check it against the same profile. |
| `OMC_PROVIDER_ADVISOR_PROTOCOL` | unset | Advisor: role profile (`plan`, `rescue` or `final`); takes effect only with `OMC_PROVIDER_ADVISOR_INPUT=1`. |
| `OMC_PROVIDER_ADVISOR_INPUT` | off | Advisor: `1` turns on the shaped input and the verdict mode. |
| `OMC_PROVIDER_ADVISOR_JOURNAL` | off | Advisor: `1` turns on the two-row consultation journal and makes the event parameter required. |
| `OMC_PROVIDER_ADVISOR_EVENT` | unset | Advisor: event of the consultation (`plan`, `test-failure`, `final`, `other`) when `--event` is not given. |
| `OMC_PROVIDER_ADVISOR_LOG_FILE` | `<stateDir>/advisor.jsonl` | Advisor and task journal: advisor journal file. |
| `OMC_PROVIDER_ADVISOR_LIMIT` | off | Advisor: `1` turns on the consultation limit and the top-model queue. |
| `OMC_PROVIDER_ADVISOR_LIMIT_PER_TASK`, `OMC_PROVIDER_ADVISOR_LIMIT_PER_GROUP` | `advisor.limits.perTask` (`4`), `advisor.limits.perGroup` (`4`) | Advisor limit: consultations per task and per group (the team of the worker). |
| `OMC_PROVIDER_ADVISOR_TOP_SLOTS`, `OMC_PROVIDER_ADVISOR_QUEUE_WAIT_MS` | `advisor.limits.topSlots` (`2`), `advisor.limits.queueWaitMs` (`15000`) | Advisor limit: slots of the top-model bucket and the wait in its queue. |
| `OMC_PROVIDER_ADVISOR_LIMIT_FILE` | `<stateDir>/advisor-limit.json` | Advisor limit: state file. |
| `OMC_PROVIDER_ADVISOR_DIFF_BASE` | `HEAD` | Advisor input: git ref the task diff is taken against. |
| `OMC_PROVIDER_ADVISOR_CAP_INPUT` | `250000` | Advisor input: hard cap of the whole input, characters. |
| `OMC_PROVIDER_ADVISOR_CAP_FILE`, `OMC_PROVIDER_ADVISOR_CAP_FILES_TOTAL` | `50000`, `200000` | Advisor input: bytes per named file and in total. |
| `OMC_PROVIDER_ADVISOR_CAP_FILE_COUNT` | `6` | Advisor input: number of named files and of untracked files. |
| `OMC_PROVIDER_ADVISOR_CAP_DIFF_FILE` | `24000` | Advisor input: characters of the diff of one file. |
| `OMC_PROVIDER_ADVISOR_CAP_MATERIAL_HEAD`, `OMC_PROVIDER_ADVISOR_CAP_MATERIAL_TAIL` | `1800`, `1200` | Advisor input: head and tail kept of a long field. |
| `OMC_PROVIDER_ADVISOR_CAP_ADVICE` | `4000` | Advisor verdict mode: protective cap of the advice text, characters. |
| `OMC_PROVIDER_ADVISOR_CLAUDE_BIN` | `advisor.claudeBinary`, else the first `claude` on `PATH` outside generated shims | Test only: claude binary of the advisor. |
| `OMC_PROVIDER_ADVISOR_TIMEOUT_MS` | `advisor.timeoutSeconds` times 1000 (`600000`) | Test only: time limit of a consultation. |
| `OMC_PROVIDER_ADVISOR_ROLE_FILE` | `advisor.roleFile`, else `templates/provider/advisor-role.md` | Test only: plain text role file that replaces the role. |
| `OMC_PROVIDER_TASK_LOG` | on | Task journal: `off` disables `provider-task-log.cjs write`. |
| `OMC_PROVIDER_TASK_LOG_ROTATE_BYTES` | 8 MiB | Task journal: size at which `tasks.jsonl` rotates to `tasks.jsonl.1`. |
| `OMC_PROVIDER_PROXY_PROFILE` | none | Proxy: profile to read. |
| `OMC_PROVIDER_PROXY_UPSTREAM` | profile `baseUrl` | Proxy: provider base URL; from the environment it must be a loopback address. |
| `OMC_PROVIDER_PROXY_API_KEY_COMMAND`, `OMC_PROVIDER_PROXY_API_KEY_FILE`, `OMC_PROVIDER_PROXY_API_KEY_ENV` | profile `apiKey` | Proxy: key source. |
| `OMC_PROVIDER_PROXY_DIR` | `<profile stateDir>/proxy` | Proxy: state directory. |
| `OMC_PROVIDER_PROXY_PORT` | `33177` | Proxy: loopback port (`0` = a free port). |
| `OMC_PROVIDER_PROXY_MAX_CONCURRENCY` | `4` | Proxy: requests in flight to the provider. |
| `OMC_PROVIDER_PROXY_IDLE_TIMEOUT` | `0` | Proxy: seconds of idleness before the server stops (`0` = never). |
| `OMC_PROVIDER_PROXY_RETRY_MAX_ATTEMPTS`, `OMC_PROVIDER_PROXY_RETRY_BASE_DELAY_MS`, `OMC_PROVIDER_PROXY_RETRY_MAX_DELAY_MS`, `OMC_PROVIDER_PROXY_RETRY_AFTER_CAP_MS`, `OMC_PROVIDER_PROXY_RETRY_JITTER_MS` | `0`, `1000`, `30000`, `120000`, `0` | Proxy: retry tuning. |
| `OMC_PROVIDER_PROXY_MAX_BODY_BYTES`, `OMC_PROVIDER_PROXY_HELD_BODY_CAP_BYTES` | 64 MiB, 64 KiB | Proxy: request body kept for replay and held part of a 429/5xx body. |
| `OMC_PROVIDER_PROXY_CONNECT_TIMEOUT_MS`, `OMC_PROVIDER_PROXY_RESPONSE_HEADER_TIMEOUT_MS`, `OMC_PROVIDER_PROXY_STOP_GRACE_MS` | `30000`, `300000`, `2000` | Proxy: timeouts. |
| `OMC_PROVIDER_PROXY_LOG_MAX_BYTES` | 8 MiB | Proxy: size at which `proxy.log` rotates. |
| `OMC_PROVIDER_PROXY_CLIENT_TOKEN` | `auto` | Proxy: `auto`, `none` or a token of at least 8 characters. |
| `OMC_PROVIDER_PROXY_NON_RETRYABLE_PATTERNS` | none | Proxy: JSON array of regular expressions of bodies that are not retried. |
| `OMC_PROVIDER_PROXY_TEST_UPSTREAM` | none | Test only: upstream override, a loopback address. |
| `OMC_PROVIDER_BASE_URL` | none | Test only: loopback base URL (`127.0.0.1`, `localhost` or `[::1]`). Requires `OMC_PROVIDER_API_KEY_FILE`. |
| `OMC_PROVIDER_API_KEY_FILE` | none | Test only: key file read by `provider-key-helper.cjs`. Requires a loopback `OMC_PROVIDER_BASE_URL`. |
| `OMC_PROVIDER_CLAUDE_BIN` | `claudeBinary` of the profile, else the first `claude` on `PATH` outside generated shims | Test only: real or fake `claude` binary of the launcher, the wrapper and `provider-task doctor`. |
| `OMC_PROVIDER_QUOTA_URL` | none | Test only: origin of a loopback quota endpoint; the path comes from `quota.url`. |
| `OMC_PROVIDER_STOP_KILL_MS` | `10000` | Test only: delay between SIGTERM and SIGKILL of the quota guard. |
| `OMC_PROVIDER_TASK_OMC_BIN`, `OMC_PROVIDER_TASK_TEAM_BIN`, `OMC_PROVIDER_TASK_GIT_BIN` | `omc`, `provider-team`, `git` | Test only: replacements for the binaries used by `provider-task` and the task journal. |
| `OMC_PROVIDER_TASK_RESULT_MODULE`, `OMC_PROVIDER_TASK_LOG_MODULE` | `lib/task-result.cjs`, `provider-task-log.cjs` | Test only: replacements for the modules loaded by `provider-task`. |
| `OMC_PROVIDER_TASK_LOCK_LIMIT_MS`, `OMC_PROVIDER_TASK_START_LOCK_LIMIT_MS`, `OMC_PROVIDER_TASK_POLL_MS` | `10000`, `300000`, `2000` | Test only: limit of the task file lock, start-lock limit and poll interval of `_start`. |
| `OMC_PROVIDER_TASK_NOW` | the clock | Test only: clock of the grace period in `provider-task status` and `result` (milliseconds or an ISO date). |

Variables that an executor never receives: credentials (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`) and every `OMC_PROVIDER_*` variable of the parent process. The executor and its hooks receive only the names in `HOOK_ENV` from the settings env block, plus the validated advisor controls of the lead (`ADVISOR_CONTROLS` in `lib/env.cjs`: the switches `_INPUT`, `_JOURNAL` and `_LIMIT`, `_PROTOCOL` (not `final`: the final gate is fail-closed and stays with the lead's own consultations, a rescue consultation of a worker could never pass it), `_EVENT`, the limits, queue wait and `_CAP_*` caps as positive integers, `_DIFF_BASE`, and `_LOG_FILE` and `_LIMIT_FILE` as absolute paths). The wrapper copies a control only when its value passes the check, and reports a rejected one by name on stderr. The test-only advisor variables are never copied. A loopback base URL is accepted only together with the key file variable, so a forgotten test variable cannot send a real key to a foreign address.

## Quota guard

Profile fields: `quota.adapter` (`monitor-limits` or `none`), `quota.url` (full endpoint URL), `quota.authScheme` (`bearer` or `raw`), `quota.thresholds` (`pause`, `stop`, `weeklyAsWindow`), `quota.exhaustedPercent`, `quota.cacheSeconds`, `quota.pool.dir`, `quota.pool.markers`, `quota.stopPattern`. With adapter `none` there is no quota gate and no guard.

- `provider-quota [--json]` prints the plan, the 5 h window and the week without starting a model. Exit 3 means the key is missing, exit 4 means the read failed.
- `provider-quota-guard.cjs --once` runs one round. Without `quota.pool.dir` or `quota.stopPattern` (or their variables) it exits with code 2 and writes nothing. The guard reads the quota every 60 s (every 20 s from 85 %). At the pause threshold it creates the `PAUSE` marker. At the stop threshold it also creates `STOP` and sends SIGTERM to processes matching `quota.stopPattern` together with their descendants; survivors get SIGKILL after `OMC_PROVIDER_STOP_KILL_MS`. Each stopped match is recorded in `aborted.tsv` (time, pid, `--settings` file, cwd, session id). The state file `QUOTA-STATE` and the log `quota-guard.log` are written next to the markers.
- The gate before a worker start refuses with code 4 when a breaker is set, when a pool marker exists, when the key is rejected, or when a window is at or above a threshold. A failed read lets the start through (fail-open), but an existing pool marker still refuses. A refusal caused by quota writes `breaker.json` in the state directory until the reset time.
- Files in the state directory: `breaker.json`, `quota-cache.json` (successful responses only, cache lifetime `quota.cacheSeconds`), `slots/` (one `slot-*.json` per running session; the lock is `slots/.lock`).


## Holding the session slots during a pause

`provider-slot-hold.cjs` keeps new provider sessions from starting while it runs: it takes every free session slot of the
profile (each take is one atomic `tryAcquireSlot` under `slots/.lock`, no separate look-then-take), marks the pause in the
slot directory (one `.pause-<pid>` per holder, claimed at the start and removed at the release; a claim the directory
refuses is retried on every pass, and until the marker stands the holder takes no slot, so the hold never degrades to
the passes alone) and keeps the pool full
with one pass every 200 ms. The mark makes the pause visible to every regular taker: while it stands, `tryAcquireSlot`
refuses a slot to everything but a holder, also when a running session frees one between the passes of the holder -
without it, a start whose polling wins the race against the next pass takes the freed capacity and keeps it until its
provider exits, spending the quota the pause protects. One file per holder, so overlapping holders keep their own claims
and the end of one does not unmark the pause of another. A holder is exempt while its own marker stands, and a marker of
a holder that died without its release is removed by the next taker like a slot of a dead owner: the pool unlocks itself.
Marker and slot files carry the start identity of their process (field 22 of `/proc/<pid>/stat` on Linux, the start
time `ps` reports on macOS, the .NET start time ticks on Windows; records of writers that could not read an identity
are judged by the pid alone), so a pid the OS hands to an unrelated process can neither keep a dead pause in force
nor inherit the exemption of its previous life. Only an identity that is read and differs counts as another life: when
the reader cannot read it (a `ps` or PowerShell probe that fails or times out, a procfs that hides the process) the
record is judged by the pid alone, so a failed probe never removes the marker of a live holder. A taker reads the
identities of all records it judges with one probe, so its scan under `slots/.lock` stays short on a near-full pool. The live set a taker reads back is scanned after its cleanup, so a
claim published while the taker read the directory refuses the taker instead of being missed.
The lock file is created complete, in one step (its owner is written into a private `.lock-*` file that is hard linked to `slots/.lock`), so a holder or a start that is killed inside its take never leaves an empty lock that the next taker would have to wait out for the lock lease of 60 seconds; a lock of a dead owner is taken over at once, and a private file left by a kill is removed once it is older than the lease.
The read-only free-slot check of `provider-task start` refuses with exit 3 on the same marker state, so a start cannot
slip past it while the pool is held but not yet refilled. It is meant
to run as the `pause_command` of the five-hour limit guard (see `tools/five-hour-guard/README.md`): the guard starts it when
a pause that holds every session begins and closes its standard input when the pause is over, when the guard is stopped and
when the guard dies, so the pool is blocked exactly while the pause lasts. At the end of its input the holder releases
exactly the slots it took (a slot of another live process stays), so a parallel free-slot check can hold a slot for a
moment but cannot take one away for good. A signal (`SIGTERM`, `SIGINT`, `SIGHUP`) that reaches only the holder releases
its slots, removes its marker and ends it, so the guard runs it again while the pause lasts. It prints one line when the
first slot is held (`holding free provider session slots (limit N)`)
and one at the release (`released N held provider session slot(s)`); a failed pass goes to stderr, at most one line per
minute. Profile and state directory come from the environment like with every provider tool
(`OMC_PROVIDER_PROFILES_FILE`, `OMC_PROVIDER_PROFILE`, `OMC_PROVIDER_STATE_DIR`, `OMC_PROVIDER_MAX_SESSIONS`); a profile
that cannot be loaded ends the holder with exit 2. Tests: `tests/scripts/provider-slots.test.ts` and the provider pool
cases in `tests/tools/five-hour-guard.test.ts`.

## Task result and journal

- `lib/task-result.cjs` evaluates a task result without side effects (`evaluateResult`). Three native OMC channels feed it: a worker status `blocked` with a reason, a `failed` task with an error, and a `completed` task whose result is a DoneClaim. The DoneClaim is parsed strictly: lines `Key: value` with the keys `Summary`, `Files`, `Verification`, `Risks`, `Status`, `Gaps`, `Required`, `Unverified`, `Cause`, `Evidence`, `Points`, `Subagent skip reason`, `Subagent spawn evidence`; unknown keys, duplicates and bad values give `unknown` for review. A first non-empty line `NEED: <request>` or `ESCALATE: <lane>` is a request for a decision (`blocked` with cause `needs_decision`). The announcement and permission-question heuristics match English worker output. A journal class `integrity` (the shared part of `.git`, meaning `config` keys that matter, `hooks/*` and `info/*` except `info/refs`, changed during the task; the digest cannot tell the worker from the lead or another session) turns the evaluation of every channel except a human decision (`killed`, `rejected`: a completed claim, a request for a decision, a blocked task, a task in progress) into `failed` with a handoff. The housekeeping of the lead (`git gc`, `git repack -a -d`, `git maintenance run`, which rewrite `info/refs`) is not a change. The class comes from the `integrity` event row of the wrapper, and also from a live comparison of `.git` with the baseline that the wrapper wrote at the start of the worker, until the wrapper has run its own check, because a worker posts its result before `claude` exits. A verdict that was saved earlier as anything but `failed`, `killed` or `rejected` is turned into `failed` once, by the next `provider-task result`, when the class appears later; this also holds for a task killed after the verdict, while a verdict with the status `rejected` (the leader's decision) is never upgraded. After a kill or a reject `result` prints `status` `killed` or `rejected` with the status of the saved verdict in `verdict_status`, except for an integrity rejection, which stays printed as `failed`. A change of `.git` that is made after a verdict was read and cached is corrected only by the next `provider-task result` call, not at the moment it happens.
- `evaluateMissingTask` decides what a missing OMC task means: start-lock queue, a 60 s grace period, a dead `_start` process, or a queue ceiling (start-lock limit plus 120 s).
- A task result is checked with one read: `provider-task status ID` shows the state and the OMC task, and `provider-task result ID` evaluates the result once (the verdict is written to the task file before printing and never overwritten). The task file lives in `<stateDir>/tasks/<id>.json` and every access takes `<id>.json.lock`. `provider-task` has no time limit of its own that ends a running task: a task that does not finish is ended with `provider-task kill ID`.
- `provider-task-log.cjs <id>` prints the journal row of a task (tokens, turns, Bash calls, window fill, consultations, warnings, branch and change counts) built from the worker transcript, `<stateDir>/workers.jsonl` and `<stateDir>/advisor.jsonl`; `provider-task-log.cjs write <id>` appends it once to `<stateDir>/tasks.jsonl`. The row reaches `tasks.jsonl` only when `provider-task-log.cjs write <id>` is called explicitly: `provider-task status`, `result` and `kill` do not append it (and `result` prints the `header` only when the journal already has a row). The row carries no task text, paths or secrets. The context window is `contextWindow` for the profile models and ids with a `[1m]` suffix, 200000 otherwise.

## Task lifecycle (`provider-task`)

`provider-task.cjs` runs one task as a team of one worker over `omc team`. The worker is `executor`, started through `provider-team`, so it runs on the provider of the profile (the profile roles must keep the `executor` role: `start` refuses otherwise). It does not change plain `omc team`.

| Subcommand | What it does |
|---|---|
| `start [--cwd DIR] [--brief FILE] [--max-tool-calls N] [--model NAME] [--] TEXT` | Checks the quota gate (exit 4) and a free session slot without taking it (exit 3), writes the task file, starts a detached `_start` process and prints the 8-character id at once. The task text starts with `ptask-<id> `. With `--brief` the text says to read that file in full and carry it out. `--model NAME` runs this one task on another model: the name must have the syntax of `worker.model` (letters, digits, dot, dash, underscore, brackets; no allowlist) and a bad name exits 2 before any file is written; the name goes into the task file, `_start` passes it to `provider-team` as `OMC_PROVIDER_TASK_MODEL` (forwarded into the worker env passthrough) and saves it into the team state as `<team state>/provider-task-model.json` (the source that survives the recovery of a pane, see below), so the worker starts on it instead of `worker.model`. Without `--model` nothing is recorded and nothing is set: an ambient `OMC_PROVIDER_TASK_MODEL` in the environment of the caller is removed from the environment of `provider-team`, so the task runs on `worker.model` of the profile. The command refuses to run inside a provider session or with a foreign `ANTHROPIC_BASE_URL` (exit 2), and refuses a profile whose `roles` do not include `executor` (exit 2 before any file is written, the `OMC_PROVIDER_ROLES` override included): the task team is one worker with the fixed role `executor`, and the wrapper runs only the roles of the profile on the provider, so without that role the worker would start on Claude and the task model would be silently ignored. |
| `status ID` | One JSON line: `id`, `team`, `start`, `cwd`, `brief`, `start_exit_code`, `start_error`, `max_tool_calls`, `model`, `verdict_ts`, `status`, `worker`, `task`. A found OMC task wins over `start_exit_code` (in `status` and `result` alike: `start_failed` is a verdict only when no OMC task was found); a failed `omc team api` call shows `in_progress`; `start_failed` and `pending` come from the missing-task evaluation. `status` is `rejected` when the leader rejected the task. |
| `result ID` | Evaluates the result (see above), writes `verdict` and `verdict_ts` before printing and never overwrites a verdict of a parallel process, then prints the evaluation with `result_raw` and, when the task journal has a row, `header`. `in_progress` is not written. Every terminal exit fires the opportunistic sweep, also the no-task exits that write `killed` or `start_failed` without a matching OMC task. A rejected record is terminal input to the evaluation: the verdict is `rejected` (the leader's decision is not overwritten by worker data, also when the shutdown of the rejection was preserved and the OMC task still exists with a late completed payload, whose `result_raw` stays visible), and a rejected task without an OMC task is not run through the missing-task evaluation. A reject after a saved verdict wins in the printed `status` (`verdict_status` keeps the saved status); the same precedence as `status` and `list`, which report `rejected` first. |
| `kill ID` | Writes `killed`, then runs `omc team shutdown <team> --force`; the exit code is that of `omc`. A launcher that is still waiting for the start lock sees `killed` (or an already written verdict or rejection) when it takes the lock and ends without starting the team. A recorded team name that would hit the wrong team (its state carries the task text of another team, or the record still carries the predicted name, its state does not prove this task's ownership and a state of this task exists under another name) is not shut down: exit 1, nothing written, no shutdown call. |
| `list [--refresh]` | Statuses of all task files; `--refresh` asks `omc team api list-tasks` for each row whose status can still change: a terminal decision of the file (`rejected`, `killed`) is authoritative and is not refreshed, so the OMC task of a preserved or failed shutdown (still listed, for example as `in_progress`) cannot hide the decision. A task directory that cannot be enumerated (permissions, I/O) is a failed run (exit 1), not an empty list; a missing directory lists nothing. A single record that cannot be read (its file lock held over the limit) does not end the list: its row carries status `unknown` and an `error` field, the other records are still listed, and the run ends with exit 1. `status`, `result` and `list` end by firing the opportunistic sweep as a detached `_sweep` child: their stdout and exit code never change, the sweep reports to `tasks/sweep.log` (not to the stderr of the caller, which a capturing caller would otherwise not see the end of until the sweep finished). |
| `reject ID` | The leader's rejection: writes `rejected`, then runs the same shutdown as `kill`. Idempotent: an already rejected task over no team state of the task prints its row and ends with 0; a rejected task whose team state exists (the team outlived the stamp of the start window, or the shutdown of the first rejection was preserved) takes the shutdown again and the row reports its outcome; an already cleaned task without a persisted rejection records the decision and prints its row without a shutdown call (the row reports the timestamp the record really carries, never a fresh one that no record holds). A launcher that is still waiting for the start lock sees `rejected` when it takes the lock and ends without starting the team (the shutdown reports success because the team does not exist yet); a reject that races with the state creation is answered by the launcher itself after `provider-team` ends, for every exit code: a start can record startup failures (exit code 1) while the runtime has already persisted an active lifecycle state, so the launcher removes the team it started in that case too (its `start_error` says `cancelled while the team was starting`). Only `killed`, `rejected` or a `start_failed` verdict counts as that cancellation: any other verdict saved while the team starts (above all a `blocked` or `worker_dead` verdict that waits for the leader) leaves the started team and its state alone. The removal targets the name the team state directory shows when `provider-team` ends: a state that appeared after the name poll can carry a suffixed name (the predicted one was taken in the meantime), and the launcher persists that name into the record, so later commands target the team that really runs. A recorded team name that would hit the wrong team (its state carries the task text of another team, or the record still carries the predicted name, its state does not prove this task's ownership and a state of this task exists under another name) records the decision but shuts nothing down: `shutdown.outcome` is `skipped` (exit code 1), and the launcher corrects the record once this task's own state exists. When that removal of the launcher does not remove (preserved or failed), it clears the `cleaned` stamp that the reject had written with its own shutdown (that one ended 0 because no state existed yet), so a later sweep can still remove the team instead of skipping it for good as `already_cleaned`; a removal that removed keeps or rewrites the stamp. A failure of the task file lock (held longer than its limit) is reported as a failed run with a message on stderr (`reject failed: ...`), never as an unhandled rejection without a result. Exit codes: 0 removed (or nothing to do), 5 the shutdown kept the team (preserved), 1 a failed run (also a zero exit with the team state still there, see the cleanup rules), 2 usage. |
| `sweep [--tak] [--age-h H]` | Removes dead tasks: a finished record (verdict, kill or rejection) without a live signal and older than H hours (default 24) is removed with `omc team shutdown <team> --force` and stamped `cleaned`. A verdict that waits for the leader (status `blocked` whatever its cause, or status `worker_dead`, unless rejected) is kept (`waiting_for_leader`), so are live signals (below). Without `--tak` a dry run: one JSON line with the plan (`plan`, and `removed`/`preserved`/`failed` when `--tak`), no omc call, no write. A record that cannot be read (its file lock held over the limit, or a task file that is not JSON, empty, or not a task record) lands in `failed` with the task named, the remaining tasks are still processed and the JSON result is still printed (a corrupt file is never removed or repaired; a file that vanished between the listing and the read is skipped quietly); a tasks directory that cannot be enumerated (permissions, I/O) is a failed run the same way (a `failed` row with `id` `null`), while a missing directory stays an empty task set. A candidate whose recorded team name would hit the wrong team (as for `kill`) is not shut down (a `failed` row with the reason, no shutdown call). Exit codes: 0 nothing kept, 5 kept tasks need the leader's attention, 1 a failed removal, 2 usage. |
| `doctor` | Smoke test: runs `claude -p "Reply with just: ok" --output-format json` with the settings of a provider worker (model and effort from `worker.model` and `worker.effort`, no MCP). Exit 0 when the answer comes from the model id of the profile (with or without the suffix `[1m]`), 4 for exhausted quota, 3 without a key, 2 for bad configuration or another model, 127 without a usable `claude` binary, 1 otherwise. |
The launcher keeps retrying the save of `provider-task-model.json` every second until the team state exists or `provider-team` ends (and once more right after it ends), so a state that appears later than the name poll of `_start` watches (a slow startup, for example behind a quota wait) still gets the file, under the corrected team name when the state carries one.
The launcher also corrects the `team` field of the task record to that name: while retrying (the same lookup that finds the state), and once more after `provider-team` ends together with the final write of `start_exit_code`, so `status`, `result`, `reject`, `sweep` and the launcher's own removal of a cancelled task target the team that really runs. The lookup decides by the task text of the state, read as the team runtime reads it (`config.json`, and `manifest.json` when `config.json` is absent or has no task field): the predicted directory is this task's only when its task text proves it; a predicted directory that carries another team's task text, or does not decide yet, loses to this task's suffixed state (a name claimed in the allocation window, the runtime resolves a suffixed name for this task then), so a shutdown never removes the unrelated occupant. An undecided predicted directory does not end the name poll.

Files (in `<stateDir>`): `tasks/<id>.json` (fields `id`, `team`, `start`, `cwd`, `brief`, `text`, `max_tool_calls`, `model`, `start_pid`, `start_pid_starttime`, `omc_started_at`, `queue_ts`, `start_exit_code`, `start_error`, `verdict`, `verdict_ts`, `killed`, `rejected`, `cleaned`), `tasks/<id>.log` and `tasks/<id>.err.log` (output of `_start` and of `provider-team`), `tasks/sweep.log` (diagnostics of the detached `_sweep` child of `status`/`result`/`list`), `locks/start-<hash>.lock` (one start per working directory at a time). The task file is read and written under `<id>.json.lock`. The team state directory is `<omc root>/state/team`, where the omc root is the one of `scripts/lib/state-root.cjs`, the same root that `omc team` uses.

Cleanup rules (`reject`, `sweep`, and the opportunistic sweep at the end of `status`/`result`/`list`): removal is always `omc team shutdown <team> --force`, which verifies the worker panes before anything is touched and preserves dirty worktrees, unmerged commits and unreadable metadata with named reasons; the `cleaned` stamp is written only after a shutdown with a zero exit whose team state directory is provably absent afterwards (only a missing directory proves a removal: an unreadable root is not one). omc ends with 0 also for a team whose state was never there (`No team state found`: nothing left, cleaned) and for a persisted legacy config without a valid instance id (`has no valid instance ID; no shutdown needed`), where the state and the worktrees remain: that case is reported as a failed removal with the reason and leaves the record unstamped, so a later sweep can still clean it. A preserved shutdown leaves the record untouched and reports the reason too. Live signals keep a task: a launcher alive (`start_pid` whose `/proc` start time still matches `start_pid_starttime`; a zombie counts as dead; a launcher that has written its end into the record, `start_exit_code` or the `start_error` of a cancelled launcher, is never alive, so on a system without `/proc` such as macOS, where no start time is recorded, a later process that reuses the pid does not keep a finished task), a worker heartbeat with a live pid (`<team state>/workers/<worker>/heartbeat.json`), and a team state whose `lifecycle_state` is `starting` or `active` without heartbeat files (a pane that has not heartbeated yet is not provably dead); a legacy config without a `lifecycle_state` counts as `active` there, because the team runtime defaults the missing lifecycle to `active` (`readTeamConfig` in `src/team/monitor.ts`). The opportunistic sweep removes only tasks whose leader event happened: a rejection, or a worker branch fully merged into the leader HEAD (or no worker branch left); every skip is reported in `tasks/sweep.log`, and a record that cannot be read (its file lock held over the limit) is reported there while the scan goes on with the remaining tasks.
A manifest-only team state (`config.json` absent, `manifest.json` present) is a recoverable shape, so its heartbeats decide the same way: a live heartbeat keeps the task, heartbeat files whose pids are all dead prove the panes gone, and a manifest-only state without heartbeat files is kept like a starting team. An unreadable `config.json` keeps the task as `team_state_unavailable` unless a live heartbeat or heartbeats that are all dead decide it.

The `cleaned` stamp holds only while the absence of a team state of the task is proven (the recorded name unless its state carries another task's text, or a suffixed state of the task). A stamp written while the team was still starting (a `reject` in that window shuts down a team that has no state yet and ends 0) does not hold once the team appears, even if the launcher died before it could answer the cancellation: `sweep`, the opportunistic sweep and `reject` judge that team like any other (a live signal keeps it and gives exit code 5, a dead one is removed and stamped again). A lookup that cannot decide (the state root cannot be resolved or read: permissions, I/O, a file in the place of the directory) is unknown, and an unknown never holds the stamp either: `sweep` and the opportunistic sweep report the task as kept with reason `team_state_unavailable` (exit code 5) instead of skipping it silently as `already_cleaned`, and nothing is removed or stamped over an unknown read. The same holds for the names under the state root: a late team can carry a suffixed name of the task before the record is corrected, so when that listing fails (permissions that allow the lookup of the recorded name but not the listing, I/O) the absence of a suffixed state is not proven either. The recorded name alone then decides nothing: `sweep` keeps the task as `team_state_unavailable` unless a live signal says more, `reject` and `kill` record their decision but shut nothing down by the recorded name (`shutdown.outcome` `skipped`, exit code 1), and a shutdown that removed the recorded name stamps `cleaned` only when no state of the task is left, which the failed listing cannot show. A state of the task found under a suffixed name is judged like the recorded one (lifecycle and heartbeats): a live one keeps the task (`team_state_active`, `team_alive_heartbeat`), one that cannot be decided is `team_state_unavailable`. A removal that would be refused by name (the recorded name carries another task's text, or the recorded name does not prove ownership while a state of the task exists under another name) is kept as `wrong_team_target` with exit code 5 in the dry run and with `--tak` alike, never planned for removal and then refused.
The idempotence of a repeated `reject` asks the same state: a rejected record over no team state of the task (the absence proven) prints its row and ends with 0, while a rejected record whose team state exists (the team outlived the stamp that the reject of the starting task wrote, or the shutdown of the first rejection was preserved) takes the shutdown again and the row reports its outcome (exit code 0 removed, 5 preserved, 1 failed); the row then carries the timestamp of this re-applied rejection. Over an unknown lookup the fast path does not run either: the decision is recorded and the row decides honestly (exit code 1 with `shutdown.outcome` `skipped` when the recorded name cannot be vouched for because the names under the state root cannot be listed, or `failed` when a shutdown by a name that proves its own state cannot confirm the removal; the record unstamped).

A task file that exists but is not valid JSON (an empty file included) or is valid JSON that is not a task record (no string `id`) is never taken for a missing one: `status`, `result`, `kill`, `reject` and `_start` end with exit code 1 naming the task (not exit code 2), `list` prints an error row for it and exits 1, and `sweep` reports it as `failed`; the file stays on disk exactly as it is.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK. |
| 1 | Execution failure. |
| 2 | Bad configuration or usage. |
| 3 | Missing key, missing session slot or missing shim target. |
| 4 | Refused by the quota gate. |
| 5 | Unknown worker role. `provider-task reject`/`sweep`: kept (a preserved shutdown, or kept tasks that need the leader's attention). |
| 124 | Advisor timeout. |
| 127 | Binary missing or cannot be run. |
| 128 + n | Process killed by signal n. |

## Vocabulary

Values used in state files and output. Defined in `scripts/provider/lib/vocab.cjs`; add a word there and here in the same commit.

| Area | Values |
|---|---|
| Result status | `success`, `partial_success`, `blocked`, `failed`, `capped`, `budget_stopped`, `unknown`, `in_progress` |
| Cause | `model`, `task_engine`, `environment`, `provider_429`, `quota`, `timeout`, `idle`, `no_access`, `needs_decision`, `check_failed`, `worker_dead`, `start_failed`, `empty_response`, `very_short_run` |
| Failure class | `auth`, `quota`, `throttle`, `infra`, `advisor`, `other`, `integrity` |
| Gate reason | `breaker`, `pool`, `auth`, `quota` |
| Quota level | `PAUSE`, `STOP`, `WORK` (below both thresholds; written to `QUOTA-STATE`) |
| Worker event result | `aborted-no-key`, `aborted-quota`, `aborted-bad-config`, `aborted-no-role`, `aborted-no-slot`, `end`, `integrity` |
| Advisor status | `ok`, `empty-answer-on-zero-exit`, `no-verdict`, `no-advice`, `stale`, `invalid-citations`, `stop`, `refused-limit`, `refused-task-limit`, `refused-missing-decision`, `refused-path`, `refused-env`, `refused-event`, `queue-timeout`, `timeout`, `error`, `aborted`, `empty-question`, `bad-model`, `input-error`, `start-error`, `no-binary`, `no-role`, `json-error`, `response-error`, `from-journal`, `limit-error` |
| Advisor verdict | plan `LGTM`, `CONCERNS`; rescue `proceed`, `proceed-with-changes`, `reconsider`; final `GO`, `STOP` |
| Advisor token | `ADVISOR: change`, `ADVISOR: confirm`, `ADVISOR: reject` |
| Advisor event | `plan`, `test-failure`, `final`, `other` |
| Advisor status group (summary read) | `delivered`, `advice_unavailable`, `refusals`, `errors` |
| Advisor protocol line | `TOKEN:`, `VERDICT:`, `CONCERN n:`, `SOURCE:`, `SUMMARY:`, `ACCEPTANCE CRITERIA:`, `INPUT TOKEN:` |
| Advisor parser reason | `empty`, `no-input-token`, `announcement`, `no-control-line`, `wrong-token`, `no-verdict`, `verdict-outside-dictionary`, `concerns-with-lgtm`, `wrong-concern-count`, `no-summary` |
| Advisor citation reason | `unparsed`, `file-not-shown`, `line-outside-shown` |
| Advisor question field | `DECISION`, `TRIED`, `TEST TAIL`, `HYPOTHESIS`, `EVIDENCE`, `FILES`, `QUESTION` (text before the first field) |
| Advisor role sections | `COMMON`, `PLAN`, `RESCUE`, `FINAL`, `DEFAULT` |
| Advisor limit line | `ADVISOR-LIMIT: <n> left` (`no data` when the state cannot be read) |
| Advisor journal row type | `start`, `end`, `cache`; with the journal switch off one metadata row without a `type` field is written |
| Advisor journal fields | `ts`, `type`, `consultation_id`, `job_id`, `task`, `worker`, `number`, `event`, `failure_no`, `model`, `input_hash`, `size`, `files`, `shown`, `head`, `decision_chars`, `token`, `diff_hash`, `status`, `duration_ms`, `question_chars`, `answer_chars`, `cost_usd`, `tokens_in`, `tokens_out`, `model_usage`, `advice`, `verdict`, `parser_reason`, `citations_total`, `citations_valid`, `citations_invalid`, `stale`, `token_ok`, `concerns_count`, `criteria_chars`, `cap_trimmed`, `limit_reason`, `limit_left`, `limit_error`, `retry_429`, `hit`, `source_id` |
| Advisor limit state fields (`advisor-limit.json`) | `v`, `tasks`, `groups` (entries `used`, `reserved`, `ts`), `slots` (entries `id`, `task`, `group`, `pid`, `start`, `ts`), `top`, `queue` |
| Task warning (journal) | `very_short_run`, `empty_response`, `success_without_changes`, `model_mismatch` |
| Task journal fields | `duration_s`, `window_percent`, `tokens_in`, `tokens_out`, `tokens_cache`, `turns`, `bash_calls`, `bash_failures`, `bash_last_code`, `consultations`, `warnings`, `class`, `branch`, `base_sha`, `files_changed`, `added`, `removed` |
| Task file fields | `id`, `team`, `start`, `cwd`, `brief`, `text`, `max_tool_calls`, `verdict`, `verdict_ts`, `killed`, `abandon`, `start_exit_code`, `start_error`, `start_pid`, `start_pid_starttime`, `omc_started_at`, `queue_ts`, `model`, `rejected`, `cleaned` |
| `provider-task result` output | evaluation fields, `result_raw` (result of the OMC task), `header` (one line of the task journal) |
| `provider-task` OMC statuses | `pending`, `in_progress`, `blocked`, `completed`, `failed` (OMC), plus `killed`, `start_failed` and `rejected` |
| Rescue event (`rescue.jsonl`) | `failure`, `hint`, `denial`, `consultation`, `consultation-failure`, `reset`, `breaker`, `park` |
| Rescue counter fields (`tasks/<key>/counter.json`) | `failed_checks`, `gate_denials`, `rounds`, `repeats`, `signature`, `failures`, `failures_previous`, `consultations`, `awaiting_consultation`, `parked`, `parked_written`, `breaker`, `last_green_ts`, `last_denial_ts`, `last_error` |
| Call counter file | `tasks/<key>/calls.json` (tool calls of a worker, read by the call limit hook) |
| Task team name | `ptask-<8 hex>` optionally followed by `-` and text (`TASK_TEAM_RE`, `taskSubject` in `vocab.cjs`) |

## Settings written for a session

The session settings file (`lib/settings.cjs`, `addProvider`) carries:

- `env`: the provider environment (`providerEnv`: base URL, model identifiers and names, timeouts, flags), the markers `OMC_PROVIDER` and `OMC_PROVIDER_SETTINGS_FILE`, `PATH` with the shim directory first, and an optional token.
- `apiKeyHelper`: `node provider-key-helper.cjs --profile <name>` with the profiles file path set for the helper. Removed when a token is in the env, because Claude Code warns when both are set.
- `permissions.allow`: the worker tool list (executor roles only).
- `hooks.PreToolUse`: the Bash guard. If the guard is missing or fails, the call is denied.

Shims: each shim checks that its target exists and runs it with `node`; a missing target exits with code 3.

Copies of settings files are named `provider-*.json`, `worker-*.json`, `doctor-*.json` or `*-provider.json`; copies older than two days are removed at the next start.

## Session launcher

`provider-launch.cjs` runs `claude` on the provider. It takes the `--settings <file>` of the arguments it is given (so it can be used as the starter of a launcher that passes such a file), writes a copy named `<original name>-provider.json` next to it (0600; a repeated start overwrites the same copy) and starts the real `claude` with the copy. The copy carries the provider environment, `PATH` with the shim directory first, the Bash guard hook and, in the env block, the key as `ANTHROPIC_AUTH_TOKEN` (the apiKeyHelper entry is removed then). While the local proxy of the profile runs, the copy carries the proxy address and the client token instead, and the key stays with the proxy.

- The key is read through the key helper in memory only; without a usable key the start is aborted with exit 3 before `claude` is called. The quota gate runs after that and before the settings file is read (exit 4 on refusal).
- A session slot is taken before the start and released when the child ends (`limits.maxSessions`, `limits.slotWaitMs`). A background session returns right after its start, so the slot then counts the moment of starting.
- The child environment is built from an allow-list (session variant: the terminal and `CLAUDE_CONFIG_DIR` variables, `SSH_AUTH_SOCK`, `XDG_RUNTIME_DIR` and names with the prefix `OMC_JEV`); credentials never reach it. `SIGTERM`, `SIGINT` and `SIGHUP` are passed to the child and the launcher exits with 128 plus the signal number.
- `launch.disableJevInPrintMode` (default `false`): in print mode (`-p`, `--print`) set `OMC_JEV=off` in the copy and in the child environment, because compaction cannot run in a headless session. `launch.jevWithoutCompaction` (default `false`): an inherited `OMC_JEV` value reaches the copy with the compaction point switched off. With both at their defaults the launcher changes nothing about `OMC_JEV`.
- The real binary: `OMC_PROVIDER_CLAUDE_BIN`, then `claudeBinary` of the profile, then the first `claude` on `PATH` outside generated shims.

## Worker shim and team wrapper

`provider-worker.cjs` is the `claude` of a worker pane. `provider-team.cjs` starts `omc team` with a directory first on `PATH` whose `claude` shim runs `provider-worker.cjs`, and with `OMC_TRUSTED_CLI_DIRS` naming that directory. Plain `omc team` is unchanged.

Modes of `provider-worker.cjs`, chosen from the environment:

1. `OMC_PROVIDER_SETTINGS_FILE` is set (a child process of a provider session): `--settings <that file>` is added at the end of the arguments (before `--` when present). A missing file exits with 3.
2. `OMC_TEAM_WORKER` is set (a worker of `omc team`): a role listed in `roles` runs on the provider, every other role on Claude with the provider variables removed from the environment. The removed set also contains `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN`, so a Claude worker that finds a foreign `ANTHROPIC_BASE_URL` in its environment never sends a credential to that endpoint; a worker that authenticates only through one of these variables loses that credential on purpose. Without `OMC_TEAM_ROLE` the role comes from the team state (`config.json`, then `manifest.json`); if no source names it the exit code is 5.
3. Otherwise `claude` is started with the arguments unchanged; a foreign `ANTHROPIC_BASE_URL` or a provider marker without session settings refuses (exit 3). When nothing is configured (no profiles file and no `OMC_PROVIDER_PROFILE`), the wrapper passes calls through unchanged. When a profiles file exists but no usable profile is selected (`OMC_PROVIDER_PROFILE` or `defaultProfile` names a profile that is not defined, several profiles and no selection, or `OMC_PROVIDER_PROFILE` without a profiles file), a worker exits with code 2 and does not start `claude`, because starting it would skip the credential, quota and session checks of the provider that was chosen.

A provider role gets: `--settings` from `<stateDir>/worker-settings/` (0600, no key inside, copies older than two days are removed), the tool list and `--permission-mode dontAsk` (the `--dangerously-skip-permissions` flag is dropped), `--disallowedTools AskUserQuestion`, an empty MCP configuration when `worker.mcp` is `none`, `--model` from the model of the task when there is one (sources in this order: the pane environment `OMC_PROVIDER_TASK_MODEL`, set by `provider-task _start`; the `model` field of the task record `<stateDir>/tasks/<id>.json`, resolved through the team name `ptask-<id>`; the file `provider-task-model.json` in the team state `OMC_TEAM_STATE_ROOT`, written by `_start` for the recovery path, because the environment of a recovered pane is rebuilt from the `getWorkerEnv` allowlist and carries neither `OMC_PROVIDER_TASK_MODEL` nor a state directory override; a value with a bad shape is ignored, and the resolved value is recorded in `started_with.model` with `model_source` `env`/`record`/`team_state`) and `--effort` from `worker.effort`, `--session-id`, the key as `ANTHROPIC_AUTH_TOKEN` in the process environment only (the proxy client token while the proxy runs), and a session slot. The worker rule file (`worker.ruleFile`, default `templates/provider/worker-rule.md`) is appended to the system prompt when the advisor script `provider-advisor.cjs` sits next to the wrapper; the advisor shim (named by `advisor.commandName`) is installed in the worker shim directory then.
The task-model sources apply only to a task team (`ptask-<id>`): that check comes before every source, so an ambient `OMC_PROVIDER_TASK_MODEL` exported by the caller of `provider-team` (every set `OMC_PROVIDER_*` name is forwarded into the panes) never switches a team that is not a task team; inside a task team the pane environment wins as below.

Events go to `<stateDir>/workers.jsonl`: a start row (role, name, team, provider, `session_id`, `role_source`, `started_with`), rows for aborted starts (`aborted-*`), a slot wait of one second or more (`slot_wait_ms`), a final row with the failure `class` after a failed provider worker, and an `integrity` row with the failure `class` `integrity` when the shared part of `.git` changed (exit 1). The task journal reports that class for the task whatever rows follow it. Next to the rows, the wrapper keeps `<stateDir>/git-baseline/<team>/<worker>.json` (the digest of the shared part of `.git` at the start of the observation window, marked `checked` after the wrapper's own check; files older than 7 days are removed when a worker starts, and the Bash guard refuses commands that name the directory).

`provider-team.cjs` refuses in a provider process or with a foreign `ANTHROPIC_BASE_URL` (exit 2). It sets `OMC_TEAM_WORKTREE_MODE=named` unless the user set a value, `OMC_TEAM_ENGAGED_PANE_RECHECK_MS=120000` when it is unset or empty, warns about dirty tracked files of the lead, passes the profile selectors and every set `OMC_PROVIDER_*` name to the pane through `OMC_TEAM_WORKER_ENV_PASSTHROUGH` (the pane has a clean environment), and runs the quota gate before the team starts (exit 4 on refusal).

## Advisor consultations

`provider-advisor.cjs` lets a provider worker ask a stronger model, running on the login of the host and not on the provider, for advice on one decision. A worker calls it by its bare command name (`advisor.commandName`, default `provider-advisor`): `provider-advisor "question with context"`, or the question on stdin. The answer goes to stdout. The Bash guard refuses a command with two or more expansions (`$`, a backtick, `<(`, `>(`) anywhere in its text, so a question with two or more expansion marks, or with one expansion mark (`$`, a backtick or `<(`) and a shell, interpreter or awk, sed, jq word, is written to a file and given on stdin (`provider-advisor < question.md`). The Bash guard also refuses a command with a pipe sign (`|`, `|&`, `>|`; `||` is no pipe, and `\||` is one) unless its whole text is in a whitelist of characters and forms: letters, digits, `_ . / = : , + @ % ^ -`, blanks, `|` and `||`, quoted strings without `$`, backtick, backslash, `!` or double quote inside (single quotes with no apostrophe inside), and the redirects `2>&1`, `>/dev/null`, `2>/dev/null`, `> file`, `>> file` and `2> file`. Outside quotes every other character refuses the command, among them `$`, a backtick, a backslash, `#`, `;`, `&`, parentheses, braces, globs, `~`, `!`, and `<` or `>` apart from those redirects. A command with a pipe sign that passes the whitelist is refused too when, anywhere in its text, it holds the name of a shell or an interpreter, the word `.`, `source`, `trap`, `eval`, `exec`, `alias`, `function`, `coproc`, `enable` or `builtin`, a `name()` definition, `<(`, `>(`, the word `exe`, a `/dev/` or `/proc/` path other than `/dev/null`, or an awk, sed or jq program read from a file (`-f`, or a long option by a prefix such as `--fil=p.awk`) or from the standard input (the word `-` alone, or `-` as the value of an option); there is no exception for a script file or a redirect, and the name counts also when it only reads data (`curl x | sh`, `cat x | python3 script.py`, `ps aux | grep python`, `grep source f | head`). The way out is to write the output of the first command to a file and run the second command alone, as a separate command with no pipe, to pass the input as a redirect (`python3 script.py < x`), or to write the question to a file and give it on stdin (`provider-advisor < question.md`).

The worker rule (`templates/provider/worker-rule.md`) and the advisor shim are active only when `provider-advisor.cjs` sits next to `provider-worker.cjs`; the shim is installed in the worker shim directory and the Bash guard lets exactly the bare command name through. The result format and the `NEED` and `ESCALATE` channels of the worker rule travel with the advisor script: without the script the worker starts without the rule, so those channels are not announced to it. The advisor reads its settings from the profile named by `OMC_PROVIDER`, found through the default profiles path (the worker environment does not carry `OMC_PROVIDER_PROFILES_FILE`); when no profile is found it uses the defaults of the `advisor` section.

Profile fields (`advisor.*`): `claudeBinary` (default: the first `claude` on `PATH` outside generated shims), `commandName` (`provider-advisor`), `defaultModel` (`opus`), `models` (`["opus","sonnet","fable"]`), `timeoutSeconds` (`600`), `roleFile` (`templates/provider/advisor-role.md`), `limits.perTask` (`4`), `limits.perGroup` (`4`), `limits.topSlots` (`2`), `limits.queueWaitMs` (`15000`). The model parameter is `OMC_PROVIDER_ADVISOR_MODEL`; a value outside `advisor.models` is refused with exit code 2 before anything starts. The other variables are in the environment table.

Safe call. The `claude` process of the advisor gets no tools (`--tools ""`), an empty MCP configuration, `--setting-sources ""`, `--permission-mode plan`, `--no-session-persistence`, `--disable-slash-commands` and `--output-format json`, and it starts in an empty temporary directory that is removed afterwards. Its environment is the incoming one without the provider variables, the credentials, every `ANTHROPIC_*` variable, every `OMC_PROVIDER_*` marker and override, and without the shim directories in `PATH`; a foreign `ANTHROPIC_BASE_URL` in the incoming environment is refused with exit code 2, except the address of the session of the calling provider worker itself (its settings env block sets it for every process of the session): that address is recognised by the settings file named in `OMC_PROVIDER_SETTINGS_FILE`, whose `OMC_PROVIDER` and `ANTHROPIC_BASE_URL` must equal the incoming ones, and it is cleared from the environment of the advisor like every other `ANTHROPIC_*` variable. The script sends nothing to the provider address and reads no provider key. The time limit is `advisor.timeoutSeconds` (exit 124); the advisor process stays in the process group of the worker, so a kill of the group ends it.

Role. The system prompt comes from `templates/provider/advisor-role.md`: sections `COMMON`, `PLAN`, `RESCUE`, `FINAL` and `DEFAULT`. Without the shaped input mode the `DEFAULT` section is used and the answer starts with a line `ADVISOR: change`, `ADVISOR: confirm` or `ADVISOR: reject`. With the shaped input mode and `OMC_PROVIDER_ADVISOR_PROTOCOL` set, the `COMMON` section plus the profile section is used. A missing role file or section is a refusal (exit code 2, status `no-role`), not a silent fallback.

All switches below are off by default; without them the consultation behaves as described above.

- Shaped input (`OMC_PROVIDER_ADVISOR_INPUT=1`). The question uses the fields `DECISION` (required), `TRIED`, `TEST TAIL`, `HYPOTHESIS`, `EVIDENCE` and `FILES`. The script adds the worktree diff and the untracked files, and embeds the named files with line numbers `number<TAB>code`. Long fields are cut to head plus tail on whole lines; a file over its budget is dropped whole and named in an omitted section; the markers are `[OMITTED lines a-b]` and `[TRIMMED]`. Named paths must resolve under `OMC_TEAM_WORKTREE_PATH` (or `OMC_PROVIDER_FILE_ROOT`) and must not match the credential patterns of the Bash guard, the components `.git`, `.claude` and `.omc`, or key file names; a refusal is exit code 2 with status `refused-path`, a question without `DECISION` is status `refused-missing-decision`. Diff and files with a suspected secret are left out. The caps are the `OMC_PROVIDER_ADVISOR_CAP_*` variables.
- Verdict mode (shaped input plus `OMC_PROVIDER_ADVISOR_PROTOCOL` = `plan`, `rescue` or `final`). A random token is appended to the input as `INPUT TOKEN: <token>`. The answer must start with `TOKEN: <token>` and carry a line `VERDICT: <word>` from the dictionary of the profile (`LGTM` or `CONCERNS` for plan, `proceed`, `proceed-with-changes` or `reconsider` for rescue, `GO` or `STOP` for final), optional `CONCERN n:` lines (plan: one to five), `SOURCE: <file>:<line>` lines and a closing `SUMMARY:` line; a plan may add `ACCEPTANCE CRITERIA:`. Citations are validated against the files and line ranges actually shown. The final gate is fail-closed: an answer outside the format, a mere announcement, `GO` without a valid citation or with an invalid one, or `GO` after the diff changed since the input (status `stale`) fails with exit code 3. The advisory profiles are fail-open: exit code 0 and the line `ADVICE UNAVAILABLE (<reason>): continue or report to the lead`. The printed advice is capped by `OMC_PROVIDER_ADVISOR_CAP_ADVICE`; the `TOKEN` and `VERDICT` lines are never cut.
- Journal (`OMC_PROVIDER_ADVISOR_JOURNAL=1`). `advisor.jsonl` gets a `start` row before the `claude` process is launched and an `end` row with the result (refusals and start errors have only an end row). The event is a required parameter: `--event plan|test-failure|final|other` or `OMC_PROVIDER_ADVISOR_EVENT`, with `--failure-no N` only for `test-failure`; another value is refused with exit code 2. The end row holds the advice text (redacted of secrets, removed after 30 days), cost and tokens. The file is 0600 and appends run under a lock. `node lib/advisor-journal.cjs status [--window-hours N] [--path FILE]` prints the shares of delivered, refused, failed and unavailable consultations; `purge [--days N]` removes old advice text by hand.
- Limit (`OMC_PROVIDER_ADVISOR_LIMIT=1`). The number of consultations per task and per group is limited (`advisor.limits.perTask`, `perGroup`), and a machine-wide FIFO queue limits the concurrent consultations on the top-model bucket (`topSlots`, wait `queueWaitMs`). The task is the in-progress task of the worker in the team state, qualified with the team state root and the team name (native task ids are only unique inside a team, so another team does not share the counter of the same id); the group is the team name. The key is the JSON array of state root, team name and task id, so no character inside a part can merge two tasks. A refused call exits with code 2 and prints what to do next; a delivered answer ends with `ADVISOR-LIMIT: n left`. A consultation slot is committed only after advice was delivered and is returned on every error path. One retry follows a rate-limit refusal. The same question and diff as in the last delivered consultation is answered from the journal (status `from-journal`) without a model call. `node lib/advisor-limit.cjs status` is a read-only view; the Bash guard refuses `advisor-limit` to workers.

Exit codes: 0 delivered, 1 error of `claude` or an answer without the JSON result, 2 refusal (empty question, event, model, environment, path, limit, queue, role), 3 final gate not passed, 124 time limit, 127 no `claude` binary or it cannot start.

## Model gate and loopback proxy port

Two small opt-in changes outside `scripts/provider/` let a provider session work with the rest of OMC:

- `OMC_PROVIDER_MODEL_PREFIXES` (comma-separated, case-insensitive): model ids that start with a listed prefix and end with an optional context suffix such as `[1m]` are accepted by the model gate of `scripts/pre-tool-enforcer.mjs` under forceInherit when the process talks to a non-Claude provider other than Bedrock and Vertex. The session settings set it from `modelIdPrefixes`. Without it the gate is unchanged.
- `OMC_ALLOW_LOOPBACK_PROXY_PORT` (integer 1-65535): `src/config/models.ts` accepts `http://127.0.0.1:<port>` or `http://localhost:<port>` with exactly that port as `ANTHROPIC_BASE_URL` without the SSRF Guard line on stderr. The session settings set it while the local proxy is used. Other loopback addresses, other ports, `https`, credentials in the URL and metadata paths stay blocked; `validateUrlForSSRF` is unchanged.

## Security notes

- Key values stay in memory of the helper and are never printed, logged or put in an argument list.
- Environment variables that carry credentials are not passed to executors.
- The session launcher puts the key (or, next to the local proxy, the client token) into the 0600 settings copy next to the original settings file, so a child process that inherits the session environment sends the provider key to the provider address and never a stored subscription login. A provider worker keeps the key out of its settings file and passes it only in the environment of its `claude` process; the Bash guard refuses to read the worker settings directory.
- `provider-worker.cjs` refuses to start `claude` with a foreign `ANTHROPIC_BASE_URL` in the environment when no provider settings are present (exit 3), and `provider-team.cjs` refuses to run in a provider process (exit 2): reviewers on Claude would otherwise receive the provider address without provider credentials.
- A worker's environment is built from an allow-list. Unknown variables are not passed.
- The advisor runs on the login of the host with its environment cleared of the provider variables, the credentials and every `ANTHROPIC_*` variable, in an empty temporary directory, without tools; it refuses a foreign `ANTHROPIC_BASE_URL` in the incoming environment (other than the address of the calling worker's own provider session) and never reads a provider key.
- The provider tools do not guarantee the quota or provider behavior; they only check what the profile and the responses say.

## Preset: Z.ai

`examples/provider/zai.providers.jsonc` holds the Z.ai coding endpoint: base URL `https://api.z.ai/api/anthropic`, models `glm-5.4[1m]` (opus and sonnet) and `glm-5.3-flash[1m]` (haiku), model prefix `glm-`, quota adapter `monitor-limits`, error codes 1308, 1310 (quota) and 1305 (throttle), and a 1000000-token context window. Choose the key source yourself. The preset contains no personal or machine-specific values.

## Local proxy

`scripts/provider/provider-proxy.mjs` is a small reverse proxy that sits between provider sessions and the provider. One background server runs per state directory. It never starts by itself: nothing changes until `provider-proxy.mjs start` is run, and tools that look for it (`lib/proxy-state.cjs`) use the provider directly when no live proxy exists.

What it does for every client:

1. Listens on `127.0.0.1` only. There is no option to change the interface.
2. Limits the requests in flight to the provider with one global FIFO gate. A request that waits in the queue and whose client disconnects never reaches the provider.
3. Replaces the credentials of the client with the provider key, which only the server holds. `authorization`, `x-api-key`, `proxy-authorization`, `cookie` and forwarding headers (`x-forwarded-*`, `forwarded`, `via`) are never forwarded, and redirects are not followed. `x-api-key` is sent upstream only when the client sent that header.
4. Retries HTTP 429, every 5xx and transport failures before the client sees anything. The delay is `Retry-After` (seconds or an HTTP date, clamped to `retryAfterCap`) or an exponential backoff from `retryBaseDelay` to `retryMaxDelay`. A 429 or 5xx whose body matches a non-retryable pattern is passed to the client at once; with no patterns every 429 and 5xx is retried. Compressed bodies (gzip, deflate, br) are decoded for matching only.
5. Streams everything else, including server-sent events, chunk by chunk with backpressure. If the client disconnects the upstream request is aborted; if the provider breaks after the headers were sent, the client connection is destroyed instead of being left with a truncated answer.

The permit of the gate is held for all attempts and backoff sleeps of a request and for the whole response, so requests that are being retried keep their place while the provider throttles.

### Commands

```
provider-proxy.mjs start  [options]
provider-proxy.mjs stop   [--profile NAME | --state-dir DIR]
provider-proxy.mjs status [--json] [--profile NAME | --state-dir DIR]
```

`start` validates the options and the key without side effects (exit 2 or 3 before anything is created), takes `start.lock`, starts the detached server, and waits until `proxy.pid` and `/health` answer (15 s at most). A server that is already running for the same upstream is left alone (`already running pid=... port=... limit=...`); a different limit is only reported. A running server for another upstream is stopped and replaced. `stop` sends SIGTERM, waits 3 s, then SIGKILL, and is idempotent. `status` exits 0 when running and 1 when not; `--json` prints `running`, `pid`, `port`, `upstream` and `counters`.

Exit codes: 0 ok; 1 not ready, port in use, or not running (`status`); 2 bad configuration or usage; 3 no usable key, or a start already in progress.

### Options

Precedence: command line, then the `OMC_PROVIDER_PROXY_*` variable of the option (listed in the environment variable table), then the profile named with `--profile` (or `OMC_PROVIDER_PROXY_PROFILE`), then the default. A profile supplies `baseUrl`, `apiKey` and the `proxy` fields `port`, `maxConcurrency`, `idleTimeoutSeconds`, `clientToken`, `hostCheck`, `nonRetryableBodyPatterns` and the tuning fields `retryMaxAttempts`, `retryBaseDelayMs`, `retryMaxDelayMs`, `retryAfterCapMs`, `retryJitterMs`, `maxBufferedBodyBytes`, `heldBodyCapBytes`, `connectTimeoutMs`, `responseHeaderTimeoutMs`, `stopGraceMs` and `logMaxBytes` (the option table below lists their defaults and the equivalent options). The default port `33177` is a documented constant of the proxy, not a profile default.

| Option | Default | Meaning |
|---|---|---|
| `--profile` | none | Profile to read. |
| `--upstream` | profile `baseUrl` | Provider base URL. `https`, or `http` for a loopback host. A value that comes from the environment must be a loopback address, so a stray exported variable cannot redirect the key. |
| `--api-key-command` | profile `apiKey.command` | Executable that prints the key. No shell, no arguments, 10 s limit. |
| `--api-key-file` | profile `apiKey.file` | File that holds the key. |
| `--api-key-env` | profile `apiKey.env` | Name of a variable in the server environment. |
| `--state-dir` | `<profile stateDir>/proxy` | State directory (mode 0700). Required when no profile is used. |
| `--port` | `33177` | Loopback port; `0` asks the OS for a free one. A fixed port is the default because long-lived clients cache the proxy URL. |
| `--max-concurrency` | `4` | Requests in flight to the provider. Set it to the concurrent-request allowance of your plan. |
| `--idle-timeout` | `0` | Seconds without a request in flight or arriving before the server stops; `0` = never. |
| `--retry-max-attempts` | `0` | Retries after the first attempt; `0` = unlimited while the client waits. |
| `--retry-base-delay-ms`, `--retry-max-delay-ms` | `1000`, `30000` | Exponential backoff. The base must be at least 1. |
| `--retry-after-cap-ms` | `120000` | Upper bound of a delay requested with `Retry-After`. |
| `--retry-jitter-ms` | `0` | Random jitter added to the backoff (not to `Retry-After`). |
| `--max-body-bytes` | 64 MiB | Largest request body kept for replay; larger ones get 413. |
| `--held-body-cap-bytes` | 64 KiB | Largest part of a 429/5xx body kept in memory while deciding whether to retry. |
| `--connect-timeout-ms` | `30000` | Time to open the upstream connection. |
| `--response-header-timeout-ms` | `300000` | Time between sending a request and receiving response headers. Response bodies have no total timeout. |
| `--stop-grace-ms` | `2000` | Time that requests in flight get when the server is told to stop. |
| `--log-max-bytes` | 8 MiB | Size at which `proxy.log` is rotated (one previous file is kept). |
| `--client-token` | `auto` | `auto`, `none`, or a token of at least 8 characters. See below. |
| `--non-retryable-pattern` | none | Case-insensitive regular expression, repeatable. A 429/5xx body that matches is not retried. |
| `--no-host-check` | host check on | Accept any `Host` header. |

### Protecting the key from other local users

Any local process can reach a loopback port, and the proxy attaches the real key to every request it forwards. Therefore:

- The `Host` header must be `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`; anything else gets 403 (defense against DNS rebinding from a web page).
- With `--client-token auto` (the default) the first `start` writes 32 random bytes as hex to `<state dir>/client-token` (mode 0600). The server requires the token as `Authorization: Bearer <token>` or `x-api-key` (constant-time comparison) before a request takes a place in the gate; otherwise 401 and the provider is not contacted. Clients read the token with `readClient` in `lib/proxy-state.cjs`. An explicit token is written to the same file. The server reads the token and the key itself, so neither appears in a command line.
- `--client-token none` is a compatibility mode: no token is required and clients send the fixed credential `provider-proxy-placeholder`. Do not use it on a machine that other users can log in to.
- The state directory is 0700, `proxy.log` and `server.out` are 0600. The key is held in memory only, and log lines pass through redaction (the key itself, credential-looking JSON fields and generic secret patterns).

### State directory

| File | Content |
|---|---|
| `proxy.pid`, `proxy.port`, `proxy.target` | Pid, port and upstream of the running server; `proxy.pid` is written last. Removed on a clean stop and only if `proxy.pid` still holds the pid of the stopping server. |
| `counters.json` | `ts`, `started_at`, `limit`, `total_requests`, `active`, `retry_attempts`, `retry_successes`, `rate_limit_429`. Rewritten after every finished request and kept after a stop. |
| `client-token` | Client token (mode 0600). Kept after a stop so clients keep working across restarts. |
| `proxy.log`, `proxy.log.1` | One line per finished request (method, path without query, wait for the permit, total time, final status, attempts) and one line per held provider answer with the first 512 bytes of the decoded body. Request and response bodies are not logged otherwise. |
| `server.out` | Standard output and error of the detached server. |
| `start.lock/` | Present while a `start` is in progress. |

`GET /health` (not counted, no permit) returns `status`, `port`, `upstream`, `limit`, `active`, `queued`, `total_requests`, `uptime_sec`, `retry_attempts`, `retry_successes` and `rate_limit_429`. It never contains the key.

A process is the proxy when `proxy.pid` and `proxy.port` hold valid numbers, signal 0 to the pid succeeds and, where `/proc` exists, its command line contains `provider-proxy` and `_serve`. A recycled pid therefore counts as not running, and stale files after SIGKILL are harmless: `start` removes them.

### Limits of what the proxy guarantees

- It cannot make the provider faster or raise a plan allowance; it only keeps the number of concurrent requests at the configured limit and hides throttling that passes.
- A provider error that means "no access" or "quota exhausted" is retried forever unless a non-retryable pattern recognizes it. Match the provider error code and not only its wording; a pattern that also matches an unrelated message just returns that answer immediately. An example set of patterns is in the example profile under `examples/provider/`.
- The quota endpoint of a provider is not proxied specially.
