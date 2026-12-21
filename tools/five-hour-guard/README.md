# Five-hour limit guard

An opt-in guard for people who run many Claude Code sessions at once on one Claude subscription. **It works only with a
Claude subscription (OAuth login), and only while something keeps OMC's usage cache fresh: the OMC status line with rate
limits shown (`elements.rateLimits` is not `false`) or a running `omc wait`.** Without that the guard sees no usage and
holds nothing; it says so in its log (`WARNING`, see "Input: the usage cache"). When the five-hour usage window reaches a
threshold (97 % by default), every tool call of every session that loads the hook waits until the window resets, plus a margin (see "Which sessions load
the hook"). Nothing is
denied and no signal is sent to any process: the sessions stay alive, keep their id and their connections, and a session that calls a tool stops spending at that call, after at
most one more model response (a prompt that Claude answers without calling a tool is not held: the hook runs before tool calls, `PreToolUse`, and no
event of that kind fires for such an answer). When the window resets, the waiting tool calls continue exactly where
they stopped.

It is not part of the plugin. Nothing in `hooks/hooks.json` or in the hook set of the plugin changes, no service is
installed, and `tools/` is not shipped in the npm package (`tools/` is not in the `files` list of `package.json`).
You start the guard yourself and add one hook entry to your own `settings.json` with the settings tool.

## How it works

Three scripts and one small module they share, Python 3 standard library only:

| Script | Role |
|---|---|
| `five-hour-guard.py` | the guard: a process that reads the usage cache and writes or removes the pause file |
| `five-hour-guard-hook.py` | the `PreToolUse` hook: waits while the pause file says "paused"; it reads the event from stdin as UTF-8 bytes whatever the locale (no test covers a non-ASCII value in it) |
| `five-hour-guard-settings.py` | `add`, `remove` and `check` the hook entry in `settings.json` |
| `five_hour_guard_entry.py` | the one definition of the hook entry command and of how the entry is recognised in `settings.json` (by a marker); loaded by the guard and the settings tool from their own directory (the hook does not need it) |

1. Every `--interval` seconds (30) the guard reads the usage cache. With a five-hour percentage at or above the
   threshold, from data younger than `--max-age` (180 s), and a reset time in the future, it writes the pause file
   atomically: `v`, `paused`, `since`, `resume_at` (reset time plus `--margin`, 150 s), `valid_until` (now plus
   `--heartbeat`, 300 s), `exclude`, `percent`, `pid`. While paused it rewrites the file on every tick, which renews
   `valid_until`. With a weekly or model bucket pause in force the document is version 3: the same outer fields plus a
   `pauses` list (one entry per pause in force, `kind`, `resume_at`, `percent`, `id` and `family` for a bucket, and the `since` of the pause's entry) and
   `hold_cap` (see "The weekly limit and the model buckets"). The top-level `resume_at` stays the latest resume time of
   the pauses that hold every session (the five-hour and weekly ones); a program that reads `resume_at` of the pause file
   (for example one started by `pause_command`) is not moved by a bucket pause: while only a bucket pause is in force the
   file says version 3, the outer `resume_at` is the latest bucket resume time, and `pause_command` does not run.
2. The hook is registered once in `settings.json` (matcher `*`). On every tool call it checks the pause file. When the
   file says "paused" and is valid, the hook waits (it polls every 2 s; a hand-written `--poll` is kept between 0.1 and 5 s, so a call is released within a few seconds of the end of the pause) without printing anything and without denying the
   call, so the model has no reason to retry and makes no extra request. When the file is gone or no longer valid, the
   hook exits 0 and the tool call proceeds. A version 3 document is judged per session: the five_hour and weekly entries
   hold every session, a model_weekly entry holds the sessions whose current model belongs to the bucket (the bucket id
   or family contained in the model id); the model comes from the last assistant entry of the transcript the event names
   (read from the tail of the file only), and a model that cannot be determined (no transcript, an unreadable one,
   `<synthetic>`) is held by nothing.
3. At `resume_at` the guard removes the pause file. Before that it resumes early when a fresh cache shows less than
   `threshold - 10` percent (the window was reset sooner than the cache said), and it extends the pause while the cache
   still shows the threshold with a later reset time. A held call lasts at most the `timeout` of the hook entry (21600 s unless
   raised): when such extensions take a pause beyond that minimum the guard logs a WARNING once (`pause-beyond-timeout`) and goes on, because Claude
   Code releases a call that has waited longer than the timeout whatever the guard does, and ending the pause early would let the calls that
   arrive later through; raise the timeout with `five-hour-guard-settings.py add --timeout` if pauses that long are expected. In a version 3 document the guard also writes `hold_cap`, the smallest timeout of the hook entries it checks: the hook stops holding that many seconds before its own timeout and lets the call through, logging `hold-capped`; the pause file stays and the next tool call waits again (see "The weekly limit and the model buckets").

The guard never publishes a pause over a file that is not a pause of this guard (one that appeared after the start, for example on a shared or mistyped path): the tick reports it and nothing is stored or published; a first publication is made with a hard link (where links are not supported, with an exclusive reservation of the destination that the pause file is then exchanged with, only while it is still the file at the path; a publication that fails removes that reservation the way the end of a pause removes the pause file, moved aside in one step and compared, so a file that took its place is put back or kept under its new name and the log says so), so a file that appears in that instant is kept too (whether the file exists is looked at once, and that look decides between the exclusive write, which is also the one of a renewal that finds the file gone since it was validated (a file that comes in then is kept and the tick reports it), and the replacing write; a renewal puts the new file in place by exchanging it with the file at the path (Linux `renameat2` with `RENAME_EXCHANGE`) and looks at the file it got: the path is never empty, which the hook would read as no pause, and a file that came in after the look is exchanged back and kept, and the tick reports it; where the system, the C library or the file system cannot exchange two paths, the file is looked at once more and replaced by a plain replace while it is still the one that was validated (Windows refuses a replace while another process holds the file open, as the hook does while it reads it: the replace is then tried again for about a fifth of a second, each time after a new look), and the tick reports an `ERROR` and replaces nothing when it is not; a second file that comes in between the exchange and the exchange back stays under the temporary name of the write and the error names it; so does the file that came in when the exchange back itself fails, and the new file then stays at the path, where it is a pause that is in force: the error says both). The pause is stored in the state file before its pause file is published, so a pause file never exists without a stored pause behind it (a failing state write delays the pause to the next tick that can write). The state file is put in place the same way: a write replaces the file that is at the path when the write starts, by an exchange, or is a first publication where there is none, so a file that comes in at its path after the check of the settings is kept and the write fails with an `ERROR` (where two paths cannot be exchanged, a plain replace after one more look, as for the pause file). Paths are compared with the case rules of the platform (Windows, macOS), also for files that do not exist yet. The wiring check compares the registered entry with the entry the guard generates (the same command `add` writes, built by `five_hour_guard_entry.py` from the pause file and `hook_log_file` of the guard, the hook next to it and the interpreter that runs it, so an entry written with `--hook`, `--python` of other paths is reported too): an entry other than the generated one produces a warning with the correct entry to paste (a hand-written entry is never an error). It also warns about a handler that runs in the background (`async`) or has a `timeout` missing, not a finite number (an integer too large for a float counts: JavaScript reads it as Infinity) or below 21600 s, and, for a command of the shape that `add` writes, when the hook it runs is missing or cannot be read, or the interpreter is missing or cannot be run (absolute paths without a `$`, since only the session knows what another path names; the shell test of the command ends with status 0 then, so the entry holds nothing, for example after the directory of the scripts was moved or removed). A check of the entry that fails on something it did not expect is reported as a warning and never stops the guard from starting or from entering a pause. At every wiring check (also after the start, when settings were rewritten) it warns about an entry whose `--log` is one of the runtime files or programs of the guard (including the hook, interpreter and scripts the entry names), and the entry it offers to paste does not copy such a log, and no pause is published or renewed while such a log is a runtime file or a program (the hook would append its lines to it; the error names the entry, and the refusal stays until the guard is restarted, like the protection of a program that a rewrite removed); it also warns when the hook, interpreter or launcher a registered entry names is the pause file, state file, log or lock file of the guard (a pause that would replace the program is refused, and so is every later write of the state file and of the pause file: the entry into a pause, each renewal and the end of a pause check the registered entries again). Every word of the commands of every other hook (of any event) and of the status line in `settings.json` counts too, without the guard knowing what the command does with it (see False alarms): a word with a directory part is that path (a relative one, `./prog` or `sub/prog`, is also that path in each existing directory that another word of the whole command names), a word without one is the file of that name in the working directory of the guard in each directory of the `PATH` of its simple command (a `PATH=dir` assignment in front of it, filled in with the values of its parameters before it is split, else the `PATH` of the guard; a relative entry, also of the `PATH` of the guard and of the `env` of `settings.json`, is also looked up from each directory that the command names, `cd /dir; PATH=bin prog`), and in each existing directory that any other word of the whole command names (`cd DIR; prog`, `env -C DIR prog`, `--directory DIR`: the shell may run the word from there, and no command is recognised; the same for the words of a quoted command inside it, `env -C DIR sh -c 'prog x'`); a `$NAME` or `${NAME}` in a word is also filled in with each value that a `NAME=value` word of the whole command gives it (the word of a `${NAME:=word}` or `${NAME=word}` anywhere in the command is such a value too, since it assigns NAME for the words that follow), in any order and none expanded by another, a value that fills in a parameter is also split at its blanks and each word of it is a candidate too, as the shell splits an unquoted expansion (the guard does not tell whether the expansion was quoted), and a variable that neither the command nor the guard has stays as written; the text values of the top-level `env` object of the same `settings.json` count as values too, and its `PATH` is also a list of directories where a word without a directory part is looked up (the hook processes get that environment and the guard does not; the `env` of other settings files, project and local ones, is not read); `${NAME:-word}`, `${NAME-word}`, `${NAME:=word}` and `${NAME=word}` are filled in with the values of `NAME` (those of the command, the one of the guard) and with the word, `${NAME:+word}` and `${NAME+word}` with the word and with nothing (the guard does not decide which one the shell takes; a word that holds a parameter is filled in innermost first, pass after pass until a pass changes nothing, and parameters that refer to each other in a cycle (`A=$B B=$A`) are a command that is not read to its end; `${NAME%pattern}`, `%%`, `#` and `##` are filled in with the value and with every cut of it that the pattern can make, from the end or from the start, the shortest and the longest not told apart, after the pattern itself is filled in like any word (`${NAME%$SUFFIX}`) and its backslash escapes are read as a shell reads them (`${NAME%\.py}`); `${NAME?word}` and `${NAME:?word}` with the values only; `${#NAME}` with the length of each value; the forms that only Bash has, `${NAME/x/y}`, `${NAME:off:len}`, `${NAME^^}`, `${NAME,,}` and `${!NAME}`, are not filled in); the words of a quoted argument (that of `-c` or `-S`), the part of a word after `=` and the value glued to a short option (`-oFILE`) are words too. A word with `*`, `?` or `[` is also every file that the shell expands it to (at most 4096; more is a command that is not read to its end). A word with a brace expression that has a comma or a `..` range (`{a,b}`, `{1..3}`, nested ones too) is also every word that Bash makes of it, as the shell may do that before any other expansion (more than 4096 is a command that is not read to its end; `{}` and `{a}` stay as written, so `find -exec cmd {} \;` is no reason to refuse). A Bash quote `$'...'` is also read as the text that Bash makes of it (hex, octal and Unicode escapes, `\n` and the other one-character escapes; an unknown escape keeps its backslash), `$"..."` is the same word without its dollar sign, and the words as written stay candidates too, as in a shell that has no such quote. The text is read as the settings tool reads it (a backslash and newline that is not an escaped backslash are removed first, as the shell does, also inside single quotes, where the shell keeps them (the quotes are not told apart); an unquoted `#` that starts a word comments out the rest of its line (except the comment that is the marker of the entry of this guard: what stands after it stays read); a `#` inside a word, in quotes or after a backslash is text, so is every `#` in a command with `$'...'`, a backtick or `<<` (a here document), and in the text of a quoted word that is read as a command (`sh -c '...'`), where a file named after it is a false alarm; a newline ends a command as `;` does), never run (a command that is longer than 64 KiB or has more than 4096 words or more than 4096 named files, or that nests quoted commands three levels deep, is not read to its end: see False alarms). The commands next to the hook in an entry of this guard count too, except the files that the entry names itself (hook, interpreter, launcher, pause file, hook log and the files of its tests). A hook of another tool is as much a file the guard must not write to as ours, so a file that any such word names is refused as `state_file`, `pause_file` or `log_file` at the start and at every write. The command of an entry is read with its quoting, so a quoted hook, interpreter or log path that ends in `;` stays that path. A relative hook, or an interpreter given with a directory part, counts as the file it names from the working directory of the guard in these checks (a session resolves it from its own directory, which the guard cannot know); an interpreter given by its bare name counts as the file the `PATH` of the guard resolves it to, as in the wiring check, and a launcher as the file that the `PATH` of its entry (a `PATH=dir` assignment before it, also after `env`; assignments in front of the command are expanded in the order of the shell, so `PATH=dir PATH=$PATH:/usr/bin cmd` keeps `dir`) resolves it to, else of the guard. Nothing is appended to a `log_file` that a registered hook, interpreter or launcher occupies (the notice goes to stdout only; `settings.json` is read at most once per tick for this, and once more when a scan has found a program that no earlier scan found, not for every line). The programs found in `settings.json` stay in force until the guard is restarted: a file that cannot be read (a rewrite in progress, a broken edit) does not open a write, and neither does a rewrite that removes an entry, since a running session keeps the entry it loaded (so a program that was once named there cannot be the state, pause or log file of the guard until it is restarted); the wiring check warns that the file cannot be read. A guard that has not read the file to its end even once since its start (it is damaged at that moment) writes nothing, naming the file in the error, until one read succeeds (the next tick after the file is repaired); a settings file that does not exist is a read that succeeded, with no hook in it. `add` refuses a value of the wrong type for the keys `state_file`, `log_file` and `usage_cache` as the guard does, and treats the bundled hook and the entry module as protected files even when another hook is registered. Neither the guard nor the hook reads a document larger than 1 MiB (the pause file, the state file, the usage cache, the configuration and `settings.json`): a mistaken path or a file replaced by a huge one is read like a document that cannot be decoded, not to its end. The guard and the hook append to their logs without following a symbolic link at the last component and only to a regular file (a link
in a shared directory cannot redirect the write; where Python has no `O_NOFOLLOW`, on Windows, each of them refuses a path that is a link or a reparse point before it opens the log). The guard removes the pause file on SIGTERM and SIGINT and on every orderly exit (also when an earlier removal of the file failed and is still
pending, or when the removal that the stop itself makes fails: the stop tries it once more; and also when the unpaused state cannot be written at that moment: the file goes anyway, the stored pause stays and a restart keeps it only while it lasts), so a stop or a restart (also
`systemctl --user restart`, which a change of `exclude` needs) releases the waiting sessions. The restarted guard brings
the pause back from its first fresh reading of the cache, within one check; when the cache is stale at that moment the
sessions run until a fresh reading shows the threshold. After a crash (SIGKILL, an uncaught exception) the state file
keeps the pause: the restarted guard resumes it (and checks the hook entry first, as at any start; while a pause lasts the entry is checked again, at most once per
`--warn-every` seconds, so a hook removed meanwhile is reported), and when it does not come back the pause file lapses within
`--heartbeat` seconds.

At start the guard checks that the directories of `pause_file` and `state_file` exist and can be written to (status 2
otherwise). A write that fails later (the directory is removed, the disk is full) is logged as `ERROR` and tried again at
the next check; the guard keeps running. A reset time more than 5 h 15 min ahead is not believed (a window is five
hours): `WARNING (reset-too-far)` and no pause.

One guard per state file and one per pause file: a second guard with the same `state_file` or the same `pause_file` stops with
status 2 (it takes an exclusive lock on `<state_file>.lock` and on `<pause_file>.lock`, empty files next to those files; on Windows, where Python has no `fcntl`, the same files are locked with `msvcrt.locking`; only a platform with neither has no lock). A running guard looks at every tick, and before it publishes a pause, whether each lock file still is the file it holds the lock on. When cleanup or another process removed or replaced one, the guard locks the file that is at the path now and goes on; when another guard holds it already, this guard logs that, publishes and removes no pause, and stops with status 1 (the pause file is left to its heartbeat; the service manager starts the guard again); when the path cannot be opened (its directory is gone) the tick fails like a write that fails and the next tick tries again. At start the guard removes a pause file nobody owns, but refuses to start (status 2) when the existing file is not a pause file of this
guard (a mistyped `pause_file` must never delete another file; a symbolic link there, dangling or pointing at a valid pause document, counts as such a file and is left alone; the file is looked at again right before it is removed, so one that appeared or changed since the start check is kept, and the start stops with status 2; the path is then moved aside in one step and what was moved is compared with what was looked at, so a file that took its place in between is put back by a hard link (where links are not supported, or when another file is at the path by then, it is kept under its new name and the log says so, because a rename back would replace a file that comes in that very instant) and never removed (the name it is moved to is new every time, so a file that was kept under one earlier is never replaced); the guard and the hook open the pause file without following a link and check the opened descriptor, so a regular file swapped for a link between the look and the read is not read through the link), and relies on the lock on `<pause_file>.lock` to tell a running guard from a leftover (a pid in the file proves nothing: it can belong to an unrelated process after a crash; only on a platform with no lock at all the pid and a current heartbeat decide, at the start, again before every publication of a pause and again before the pause file is removed: a guard that finds the pause of another running process publishes nothing, removes nothing and stores no state of "not paused" under it). Two guards must not share one `pause_file`: with different state files they would overwrite each
other's pause (the lock on the pause file stops the second one).

### The hook never wedges a session (fail-open)

| Situation | Result |
|---|---|
| no pause file | the shell guard of the hook command exits 0 without starting Python (2 to 4 ms per tool call, measured on a loaded machine) |
| `python3` or the hook file named in the entry is missing, or the hook file is not readable (Python would exit 2 on a script it cannot open) | the same shell guard exits 0; `check` ends with status 1 and names the file, and a guard with `settings_file` set names it in a `WARNING` at start and while it pauses |
| pause file is a symbolic link (whatever it points to: it could be the live pause of another guard), unreadable, not JSON, not an object, lacks a numeric `since` or an integer `pid` (the guard would not own it), or `paused` is not the JSON value `true` (`"false"`, `1` and `"true"` are not) | the tool call passes |
| the pause file is larger than 1 MiB (the guard writes about 200 bytes plus `exclude`, which it keeps under 64 KiB; the hook reads at most 1 MiB plus one byte, so a mistaken path that holds a huge file does not stall the call) | the tool call passes |
| `valid_until` or `resume_at` missing, not a JSON number (a string or a boolean is not one), NaN or infinite; `exclude` or `only` present and not a list of strings | the tool call passes |
| `valid_until` in the past (the guard is dead: it renews the file every tick) | the tool call passes |
| `valid_until` more than 3600 s ahead (the guard writes it at most 1800 s ahead), or `resume_at` more than 21600 s ahead in a version 2 document (the five-hour pause believes no reset time further than 5 h 15 min, plus a margin of at most 1800 s) | the tool call passes |
| `resume_at` more than 900 s in the past, in a version 2 document | the tool call passes |
| in a version 3 document a `resume_at` far ahead or far in the past (the document of a weekly or bucket pause carries no bound of its own) | the call waits no longer than to `valid_until` or to the hold cap: the guard renews `valid_until` every tick, at most 1800 s ahead, and the hook stops 30 s before `hold_cap` |
| the hook runs longer than its `timeout` in `settings.json` (21600 s, longer than a window plus margin) | Claude Code cancels the hook and, on `PreToolUse`, the tool call goes on, according to its [hooks documentation](https://code.claude.com/docs/en/hooks) ("Timeouts", read on 2026-11-21) |
| the session id starts with a prefix of `exclude` | the tool call passes |
| the pause file has no `v` equal to the integer 2 or 3 (the versions the guard publishes) | the tool call passes |
| in a version 3 document: `pauses` missing, not a list or empty, an entry without a kind or without a numeric finite `resume_at`, or a `hold_cap` that is neither missing nor a positive number | the tool call passes |
| the pause names `only` prefixes and the session id starts with none of them | the tool call passes |
| `ANTHROPIC_BASE_URL` is set to a host outside `anthropic.com`, or `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` or `CLAUDE_CODE_USE_FOUNDRY` is `1` or `true` (any case), or the model of the session is a Bedrock or Vertex model id (the rule of `src/config/models.ts`: the first of `CLAUDE_MODEL`, `ANTHROPIC_MODEL` that is not blank decides; only when neither is set, the tier variables `OMC_MODEL_MEDIUM`, `OMC_MODEL_HIGH`, `OMC_MODEL_LOW` and their `CLAUDE_CODE_BEDROCK_*_MODEL` and `ANTHROPIC_DEFAULT_*_MODEL` counterparts; an id such as `us.anthropic.claude-sonnet-4-6-v1:0`, `anthropic.claude-...`, an inference-profile ARN of a Claude model, or `vertex_ai/...`), or `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is not blank | the tool call passes: that session does not use the Anthropic subscription window. The hook sees only the environment of the session: a session that has `ANTHROPIC_API_KEY` set but runs on the subscription (the key was declined at the prompt) is not held either, so leave the variable unset in subscription sessions you want to protect |
| any exception inside the hook | exit 0 |

A dead guard therefore releases the sessions within `--heartbeat` seconds (300 by default, more with a long `--interval`, 1800 at most), and a pause file
written with absurd times holds nobody for longer than 6 hours (a version 2 file) or for longer than its `valid_until` lies ahead, 1800 s at most
(a version 3 file).

## Input: the usage cache

The guard reads the file that OMC's usage monitor writes (`src/hud/usage-api.ts`):

```
<CLAUDE_CONFIG_DIR, else ~/.claude>/plugins/oh-my-claudecode/.usage-cache-anthropic.json
```

This is the default of `usage_cache`. Fields used:

| Field | Meaning |
|---|---|
| `timestamp` | milliseconds since the epoch of the last write of the entry |
| `source` | the provider of the entry; an entry whose `source` is not `anthropic` (another provider's cache) is not acted on (`cache-source`); OMC always writes it |
| `data.fiveHourPercent` | utilization of the five-hour window, 0 to 100 |
| `data.fiveHourResetsAt` | end of the window, an ISO 8601 string |
| `error`, `rateLimited`, `lastSuccessAt` | a refresh that failed or was rate limited rewrites the entry with a fresh `timestamp` but keeps the old `data`; the age of the data is then counted from `lastSuccessAt` (milliseconds), and from `timestamp` otherwise |
| `data.weeklyPercent`, `data.weeklyResetsAt` | utilization of the weekly limit and its reset time; present only where the plan has one. The weekly module (off by default) reads these |
| `data.sonnetWeeklyPercent`, `data.sonnetWeeklyResetsAt`, `data.opusWeeklyPercent`, `data.opusWeeklyResetsAt` | weekly quotas of the Sonnet and Opus families; optional |
| `data.scopedWeeklyBuckets` | weekly quotas of further model families (`id`, `label`, `percent`, `resetsAt`, `isActive`), for example Fable; optional |
| `data.extraUsage*`, `data.enterprise*` | extra usage or enterprise credits fields. Their presence tells the guard that this account pays with credits (see "Credits") |

While the usage API answers with a rate limit, OMC waits longer before each next try, up to 5 minutes, and the data keeps its age
since the last successful fetch: it grows older than `--max-age` (180 s), and the guard does not act on it (`cache-stale`) until a
fetch succeeds. A larger `--max-age` keeps the guard acting on older data through such a stretch, at the price of acting on a
percentage that old. The API can also answer without the five-hour window for a while; the cache then has no
`fiveHourPercent` and the guard holds nothing until it returns (`cache-no-percent`).

Who keeps the file fresh: only two parts of OMC write it. The OMC status line (HUD) refreshes it while it renders, at
most once per `usageApiPollIntervalMs` (90 s by default), and only when it is set up as the Claude Code `statusLine` and
does not hide rate limits (`elements.rateLimits` is not `false`; the `opencode` preset hides them). The `omc wait`
daemon polls it every minute. The guard does nothing when the cache is older than `--max-age`, so keep `--max-age`
above the poll interval; a longer poll interval needs a larger `--max-age`. Where this does not work, the guard does
nothing and the hook lets everything through:

- the status line is not set up or does not show rate limits, and no `omc wait` daemon runs;
- an account without a five-hour window (an API key): the cache has no `fiveHourPercent`;
- a session routed to another provider writes another cache file (`.usage-cache-<provider>.json`), which this guard does
  not read.

The guard does not stay silent about it: at start, and then at most once per `--warn-every` seconds (600) for each kind of
problem, it logs a `WARNING` when the cache does not exist (`cache-missing`), cannot be read (`cache-unreadable`), is
older than `--max-age` (`cache-stale`), has no `fiveHourPercent` (`cache-no-percent`), or shows a percentage that is not a percentage (`cache-invalid-percent`: not a JSON number, not finite, below 0 or above 100), a timestamp more than two minutes ahead (`cache-future`), a high percentage with no reset time
(`reset-missing`) or a reset time that is not believed (`reset-too-far`). OMC rewrites the cache in place, so a read that finds an empty or half-written document is repeated up to 5 times, 0.1 s apart, before the cache counts as unreadable. Read the log once after you start the guard.

## Requirements and platforms

- `python3`, standard library only; the scripts run as `python3 -I`. Their syntax parses with the Python 3.7 and 3.8
  grammars; they were run and tested with Python 3.14 only.
- The hook entry is a shell command line (`[ -f ... ] && ... || exit 0; exec python3 ...`). Claude Code runs it with
  `sh -c` on Linux and macOS and with Git Bash on Windows, and with PowerShell when Git Bash is not installed (its hooks
  documentation, read on 2026-11-21). The entry needs a POSIX `sh`; how it behaves under PowerShell was not checked. `add` also runs the entry through `sh` as a probe, so `sh` has to be on the PATH of the process that runs `add`: run it from Git Bash, or put the `usr\bin` directory of Git for Windows on that PATH.
- Tested on Linux and macOS (the tool tests run in CI on both; on macOS they run with Bash 5 from Homebrew, and the Bash 3.2 that macOS ships as `/bin/bash` and zsh are not tested). On Windows the job `.github/workflows/five-hour-guard-windows.yml` runs the tests. It is informational: it is not a required check, so a failing test shows as a red check without blocking a merge, and the log of the run shows which test failed. No green run is claimed for it until one has been seen. The guard and the hook send no signals
  to other processes. The renewal of the pause file and the replacing of the state file use an exchange of two paths in one
  step (Linux `renameat2` with `RENAME_EXCHANGE`, so that the path is never empty and a file that came in late is never
  destroyed): where the system, the C library or the file system has none (macOS, Windows, some network file systems) they use
  a plain replace after one more look at the file, which is atomic for one file, and a program that comes in at that path in
  the microseconds between the look and the replace is replaced. The tests run the plain replace on Linux and macOS, by making the
  exchange unavailable. The exchange branch runs against the kernel call (`renameat2` of the C library) on Linux, and against a
  simulation of the call (three renames) on macOS, where the C library has no `renameat2`. The repetition of a replace that is
  refused with an access error is tested by making the replace refuse. On Windows the plain replace is the path taken (the
  exchange is not available there); the result of the Windows job for it has not been seen yet.
- The unit file is for Linux with systemd. It is an example, not a requirement: any way to keep a process running
  works.

### Tests skipped on Windows

Windows has no POSIX file mode bits, no SIGTERM to another process, no symbolic-link flag at the open and no `fcntl`, and its shell
has no execute bit. Each test that is skipped there is skipped whole, except where only one assertion needs a mode or a signal; the
reason is in the test's skip line or in the comment above it.

The counts below are lines of the source at this commit; they change with the tests. Each count is made by counting the lines that match in one file, so
the file is named in the command (a `git grep` without a path also counts the other test files of `tests/tools`, which use some of the same
expressions):

- `git grep -c "skipIf(IS_WINDOWS)" -- tests/tools/five-hour-guard.test.ts` gives 62, and the same with `tests/tools/five-hour-guard-settings.test.ts` gives 7.
- `git grep -c "IS_WINDOWS ? it.skip" -- tests/tools/five-hour-guard.test.ts` gives 1 line, a `.each` of 2 rows: 2 tests.
- `git grep -c "skipIf(process.platform === 'win32')" -- tests/tools/five-hour-guard.test.ts` gives 9.
- `git grep -c "skipIf(!IS_WINDOWS)" -- tests/tools/five-hour-guard.test.ts` gives 16, and the same in the settings file gives 1.
- `git grep -c "if (!IS_WINDOWS)" -- tests/tools/five-hour-guard.test.ts` gives 3, and the same in the settings file gives 4.

The skipped tests on Windows are therefore 63 + 2 (the `.each` rows) + 9 + 7 = 81.

- `five-hour-guard.test.ts`: 63 Windows-skipped lines (62 `it.skipIf(IS_WINDOWS)` and one `it.skipIf(IS_WINDOWS || process.platform === 'darwin')`), one `(IS_WINDOWS ? it.skip : it).each` (a test for each of its 2 rows),
  9 `it.skipIf(process.platform === 'win32')` tests (listed below), 16 `it.skipIf(!IS_WINDOWS)` tests that run only on Windows, and 3 `if (!IS_WINDOWS)` blocks inside tests that run on Windows.
- `five-hour-guard-settings.test.ts`: 7 `it.skipIf(IS_WINDOWS)` lines, one `it.skipIf(!IS_WINDOWS)` test that runs only on Windows, and
  4 `if (!IS_WINDOWS)` statements inside tests that run on Windows: 2 assertions (the mode of the settings file after `check, add, add again, remove` and after `add` creates a missing file), 1 `chmodSync` call (the interpreter test), and the `symlinkSync` of the test that replaces a settings file through a link (no link on Windows; the test still runs there).

The 63 Windows-skipped lines of the guard file, by what they need (the groups sum to 63; the `.each` is not one of the 63):

- **Stop by SIGTERM** (6 lines): the stop helper `stopGuard` sends SIGTERM, which Windows does not deliver to another process. The tests
  check the removal of the pause file at a stop, and their titles start: "an orderly stop releases the sessions", "SIGTERM removes the pause
  file", "a stop whose unpaused state cannot be written", "an early stop of a test pause retries", "a stop whose first removal of the pause
  file fails", and "a stop while the removal of the pause file is still pending". The `.each` ("a stop during %s reports the removal") is one
  test for each row of its table and is not one of these lines.
- **Signals to a pause command** (2 lines): a pause command that ends with a guard that is stopped or killed (SIGKILL is not sent on
  Windows), and a pause command that ends with a status of -9.
- **Locks** (7 lines): the test whose driver removes `fcntl` to exercise `msvcrt.locking`, the three tests where no lock is available
  (`pid_alive` is not probed on Windows, so they test nothing there), the test in which a lock file is removed and created again under
  a running guard (the file is held open, and Windows does not remove an open file), and the two tests in which a guard gets SIGTERM
  before it looks at its lock files again, or while one of them cannot be looked at. On Windows the msvcrt lock is always in use.
- **Symbolic links** (2 lines): a log that is a symbolic link is never written through, and a registered hook that became a link to the
  interpreter of its own entry is refused at the start.
- **A directory that vanishes while the guard runs** (1 line): Windows does not remove a directory that another process has open. The
  start refusal of a missing directory runs on Windows.
- **A named pipe as the usage cache** (1 line): the tick waits in the open of a named pipe made with `mkfifo`, a Unix facility.
- **Two paths exchanged in one step** (2 lines): the renewal tests whose second foreign file or failed exchange back is the case under test. The exchange is `renameat2` of the Linux C library, which Windows does not have, so the replace after one more look is the only path there.
- **A shell that is not on Windows** (1 line): the length of a parameter runs `/bin/sh` with a PATH of its own, which does not exist on Windows.
- **A file the test removes while it holds it open** (1 line): the driver of the reservation test removes the destination while its own descriptor is open; Windows does not remove an open file.
- **The words of a command of another hook** (34 lines, the largest group; among them the test of a launcher given by its bare name and the test of a `BASHOPTS` value): the
  rules that decide which file a word of the command runs, where its PATH is written in the text of the command, a wrapper, a brace, a
  parameter, a redirection or a split word. Their fixtures put a PATH with a directory of the test in front of a program, and that PATH
  also names `/usr/bin` or other POSIX directories with no meaning on Windows; those fixtures are not rewritten for Windows yet, which is a
  known gap of the test fixtures, not a behavior of the tool.
- **Tests added with the merge of the tool's changes from the other branch** (3 lines: a program path with `..` after a name, a PATH with an entry the scan does not know, and an assignment in the list of a loop): not run on Windows yet.
- **A directory name that is not UTF-8** (1 line; also skipped on macOS, whose file system takes only valid UTF-8 names): the test makes a directory whose name is the bytes `caf\xff` (`os.fsencode`) and checks that the guard and the settings tool keep those bytes; a Windows file name is UTF-16 text, so such a name cannot be made there.
- **A single-byte file-system encoding** (1 line): the test replaces `os.fsencode` and `os.fsdecode` with a Latin-1 pair to show that ordinary Unicode names and surrogate-escaped bytes survive the settings tool; Windows has no single-byte file-system encoding for that replacement to model.
- **A relative name after a `cd` to the test directory, with no state file** (1 line): the directory is written as the test has it, a drive path on Windows. The same check with the Git Bash form of that path is the `it.skipIf(!IS_WINDOWS)` test "on Windows a relative name after a cd to a Git Bash drive path".

The groups above are these 63 lines. The following are not in them.

- The 9 `it.skipIf(process.platform === 'win32')` tests of the guard file (`git grep -n "skipIf(process.platform === 'win32')" -- tests/tools/five-hour-guard.test.ts`
  lists them with their lines). Eight of them look a program up on
  "the default search path of the system: `command -p`, or an `env` that clears PATH (`-i`, `-iu PATH`, `-u PATH`, `--ignore-e...`, `-u` with a name
  that a parameter gives). The tests replace that path in the process of the guard through `os.confstr('CS_PATH')`, a POSIX call, so the
  lookup on the default path is not tested on Windows by these tests. The ninth (the pattern through a link) names a symbolic link made with `symlinkSync`, as the
  "Symbolic links" group does. None of the nine states a reason in its skip line; this list is the reason.
- The 16 `it.skipIf(!IS_WINDOWS)` tests run only on Windows: the nested gettext quote in a `bash -c`, the drive letter, the Git Bash form (in a PATH, in a word of a command and after a `cd`), the `;` separator of a PATH, the name `Path` of the PATH in settings.json, the Git Bash `/tmp` path and the colon of an NTFS stream.
- Inside tests that run on every system, some words of a loop are left out on Windows: `|audit` and `>audit` (NTFS forbids `|` and `>` in a file name; the test "a quoted word that starts with an operator character"), and in the test "a Bash quote $'...' (and $"...")" the `\u` escape (1 word), which Bash makes in its own locale (not UTF-8 on the Windows runner, so the byte escape of the same word runs), and a newline and a backslash (2 words), which NTFS does not take in a file name and where a backslash is a separator.
- One test that runs on Windows failed on one Windows run and passed on the next, with no change to it between the two runs: "a bucket pause is not stored when the pause path cannot be published over". On the run that failed the guard did not write its tick error within the wait budget. The cause is not established, so the test is left as it is.

Not skipped, with a Windows behavior of its own: the variable test of a command of another hook (`DIR=...; cd "$DIR" && PATH=$DIR audit`)
  runs on Windows with the log file as the `audit` file. The drive entry of its PATH (`C:/...`) is split at the colon, so that PATH is not
  known there and the command is not read to its end. The start then does not refuse a log file beside it, and the log refuses the appends
  at run time, with a notice on stdout. A state file and a pause file are refused at the start, as beside any command that is not read to
  its end.
By source, the tests that are skipped on Windows at this commit are 81: 63 Windows-skipped lines of the guard file (62 `it.skipIf(IS_WINDOWS)` and one `it.skipIf(IS_WINDOWS || process.platform === 'darwin')`), the 2 rows of its `.each`, the 7 of the settings file and the 9 `it.skipIf(process.platform === 'win32')` tests.
Totals of one past CI run 49142711118 (a temporary copy of the job in the CI workflow, which runs the three test files, with the code of this change before the fixes of review round 4): Windows, 496 tests, 416 passed, 80 skipped, 0 failed. Those totals are not the counts of this commit.

The 7 `it.skipIf(IS_WINDOWS)` lines of the settings file: five test POSIX modes and links (the hook that cannot be read, `chmod 000`;
an interpreter that is another name for the one that runs the tool; a settings file that is a symbolic link; a settings file whose mode
another program changes; the temporary file and the backup created with the mode of the original under two umasks). The sixth runs the
registration probe with a shell script named `sh` placed first on the PATH, which Windows cannot run as the shell. The seventh is the test that `add` names the `sh` it needs when the process has no `sh` on its PATH (it sets an empty PATH, which only a POSIX lookup reads). The two tests of the default settings path (`CLAUDE_CONFIG_DIR` blank or with a `~`, and the order of the sources of the path) run on Windows too: the paths they compare are written in the form the tool prints there.

The other assertions that are skipped inside tests that run on Windows, each with its test:

- `five-hour-guard.test.ts`, "options outside their range are a configuration error (status 2); the ends of the ranges are accepted": only
  the removal assertion of the stopped test pause is skipped, because a SIGTERM stop is Unix-only.
- `five-hour-guard.test.ts`, "unreadable forms of the cache, state file and settings file are warnings or a fresh start": the `pid: 1e20` case
  without a lock is skipped in its own block, because Windows does not probe the pid.
- `five-hour-guard.test.ts`, "paths that differ only by case are one file where the platform ignores case": the `--dry-run` check that the
  case-sensitive rules of Linux see two files is skipped on Windows, where the test does not run that check.
- `five-hour-guard-settings.test.ts`, "check, add, add again, remove": only the mode of the settings file after `add`.
- `five-hour-guard-settings.test.ts`, "a missing settings.json: add creates it with mode 0600": only the mode of the settings file after `add`.
- `five-hour-guard-settings.test.ts`, "add refuses an interpreter that cannot run the hook": only the `chmod` that makes an interpreter non-executable.


On Windows the execute bit is not a rule: an interpreter or a `pause_command` program is accepted when its file has the suffix
`.exe` or `.com`, the programs that the system starts, and refused otherwise (`is not executable`). A drive letter at the start of a
word, or of a PATH entry after a colon, is no separator there (`C:/dir`, `C:$X/audit`). A parameter written right after a drive (`C:$X/audit`) is refused as a file of the guard when the rest of the word names one (`/audit` here; a bare `C:$X` is refused too), as a parameter in any other path is. A colon right after a parameter (`$X:/dir/audit`) is refused unless what follows it is a plain path (no quote, backslash, parameter, pattern, `..` or further drive colon) that names no file of the guard (`$X:/usr/bin` is no refusal; the PATH that holds it is unknown instead, see below), and a colon after a letter that is no drive (`a:b$X`) is refused whatever follows it, because on Windows the colon cannot be told from a separator there. With no known cd, a relative first part before a colon is refused whatever it is, because the hook may run in another directory: on Windows a command such as `node x.js --at 12:30` is therefore not read to its end (the cost is a `hook-unread` warning, and the start refuses state and pause files that already hold foreign content; while such a command is in `settings.json`, the look at the log file is not kept, so `settings.json` is read and scanned again for every line the guard appends to its log, which costs time per line, not a refusal). The forms of the ANSI-C test with a parameter in front of a quoted drive path (`\$'C:/...'`, `$FHG_NOBODY'C:/...'`) are refused as well (status 2): an over-refusal, the safe side, which the test expects on Windows. A name relative to the working directory of a drive (`C:audit`, `C:sub/audit`, `C:sub\audit`, `C:..\hooks\sub\audit`) is refused as a file of the guard when its last parts name one; a `..` in front of such a name is dropped before the comparison, so `C:..\inny\audit` names no file of a guard that is `hooks\audit`. Every form with a backslash (`C:sub\audit`, `C:..\hooks\audit`, and the extended-length and device prefixes `\\?\C:\dir`, `\\.\C:\dir`) is read as written only when the word is quoted in the command (`'C:sub\audit'`): unquoted, the shell takes each backslash as an escape and the word names another file.

A PATH that settings.json gives (its `env`) is split at `;`, the form the system writes it in, and each drive entry is read as the
drive, so `C:\Windows;C:\bin` gives two directories. An entry with a drive but no separator after it (`C:`, `C:bin`) names the working directory of that drive, which only the session knows: it is written with a backslash in front, and the PATH is then unknown (the same refusal as an entry that starts with a backslash). On Windows the key of that `env` is read under every spelling of PATH (`Path`, `path`): MSYS maps such a key to PATH when a process starts, so it is the PATH of the hook too. A `Path=` or `PATH=` word in a command is read as the variable it names, since Bash keeps `Path` and `PATH` apart. A PATH in the text of a command is split at `:`, as the shell splits it on every
system. The form that Git Bash writes for a drive (`/c/Users/...`, and `/c` alone) is read as the drive `C:` in three places: the words of a command that name a file (its program, including a program path that is a pattern, its operands and the target of a redirection), the directories that a command names (the target of `cd` or `pushd`, the directory of `-C`, `--directory` or `--chdir`, and any word that is an existing directory), and the entries of a PATH (in the text of a command and in settings.json). A word such as `/usr/...` is not mapped as Git Bash maps it (Git Bash puts `/usr` and `/bin` in the installation directory): on Windows the guard reads it as a root-relative path of the drive of the session, so a collision with a file of the guard under such a path is not seen. Git Bash puts `/tmp` in the temporary directory of the session, which the guard does not know, so a word that starts with `/tmp` is refused when what follows it matches whole path components ending at a guard file or a directory containing it (for example, `PATH=/tmp/hooks` for an output under `hooks`), when it is empty (`/tmp`), or when it holds a pattern, a parameter or `..`; `/tmp/other-name` names no file of the guard and is no refusal. The entries of a PATH word are checked one by one, so `PATH=/tmp/hooks:/usr/bin` and `PATH=/tmp/hooks:$PATH` refuse the same way wherever the `/tmp` entry stands, and such an entry leaves the PATH unknown whatever Python version runs the guard. A colon in a word that is no drive colon and no part of the value of a `PATH=` word is the start of an NTFS stream on Windows when the text in front of it can be a file of the guard or a directory that holds one (`C:/dir/audit.py:$STREAM`, `audit.py::$DATA`, `dir/audit.py:stream`, `dir:stream`, `$X/audit.py:stream`): a write to a stream of a file is a write to the file, so the word is refused as a file of the guard. The value of a `PATH=` word keeps its colon as a separator (`PATH=/c/dir:$X prog`). A word with a colon that follows no file of the guard is no refusal (`C:/other/file.py:stream`); a colon list in another variable that holds a directory of the guard (`A=/c/dir:/c/other`) is refused, because the guard cannot tell it from a stream. A relative name in a directory that a `cd` names (`cd DIR && node ./state.json`) is compared with the files of the guard whether or not that file exists yet, as the same path written as an absolute name is. A `cd` whose operand is quoted (`cd "DIR"`) is not read as a known directory, so a relative name after it is refused as not read to its end: a refusal, not a pass. An entry of a PATH on Windows that
starts with a slash (a directory of the MSYS tree, such as `/usr/bin`) or a backslash, or that has a colon which is no drive separator (`C:\a:rel`), makes the PATH unknown: the guard then refuses a bare name it cannot place, and a name of a file of the guard that a command runs from such a
PATH is refused, not read past.

The guard and the hook send no signals to other processes.

## Install

1. Get the scripts from a clone of the repository (`git clone https://github.com/Yeachan-Heo/oh-my-claudecode`,
   directory `tools/five-hour-guard/`): `tools/` is not in the npm package (it is not in the `files` list of
   `package.json`). Copy the three scripts, `five_hour_guard_entry.py` and, if you want the unit, `five-hour-guard.service` to a stable directory,
   for example `~/.claude/five-hour-guard/`. Do not point the hook entry into the plugin cache: that path changes with
   each plugin update, and a hook entry that names a missing file lets every call through.
2. Write the configuration file, for example `~/.claude/five-hour-guard/config.json`. All paths should be absolute.

   ```json
   {
     "pause_file": "/home/me/.claude/five-hour-guard/pause.json",
     "state_file": "/home/me/.claude/five-hour-guard/state.json",
     "log_file": "/home/me/.claude/five-hour-guard/guard.log",
     "hook_log_file": "/home/me/.claude/five-hour-guard/hook.log",
     "settings_file": "/home/me/.claude/settings.json",
     "exclude": []
   }
   ```

   | Key | Default | Meaning |
   |---|---|---|
   | `usage_cache` | the OMC cache file above | usage cache the guard reads |
   | `pause_file` | required | file the hook reads |
   | `state_file` | required (not with `--test-pause`) | guard state |
   | `log_file` | none (stdout only) | guard log |
   | `hook_log_file` | none (the hook does not log) | hook log, an absolute path (the guard refuses a relative one at the start, as `add` does); used by the settings tool |
   | `settings_file` | none | `settings.json` the guard checks for the hook entry, with a loud warning in its log when it is missing |
   | `exclude` | `[]` | session id prefixes whose tool calls are never held |
   | `pause_command` | none | a program (absolute path) and its arguments, run for as long as a pause lasts (see "Other work during a pause") |
   | `weekly_pause` | `false` | watch the weekly limit too. Off by default: most plans and API keys have no weekly percentage in the cache, and OMC ships the modules off for every user |
   | `weekly_threshold` | 99 when on | weekly percentage at or above this (0 to 100) pauses or warns |
   | `weekly_resume_below` | threshold minus 10, at least half | resume the weekly pause early when a fresh cache shows less |
   | `weekly_action` | `pause` | what the weekly module does at its threshold: `pause` (holds every session, like the five-hour one) or `warn` |
   | `model_weekly_pause` | `false` | watch the weekly model buckets (Sonnet, Opus, every scoped bucket) too |
   | `model_weekly_threshold` | 99 when on | bucket percentage at or above this pauses or warns |
   | `model_weekly_resume_below` | threshold minus 10, at least half | resume a bucket pause early when a fresh cache shows less |
   | `model_weekly_action` | `pause` | what the buckets module does at its threshold: `pause` (holds only the sessions on the bucket's model) or `warn` |

   The configuration file comes from `--config <file>` or the `OMC_FIVE_HOUR_GUARD_CONFIG` variable. A command line option
   of the same meaning wins over the file, with one limit: `--weekly-pause` and `--model-weekly-pause` only switch a
   module on; one that the file switches on is switched off in the file. No path is built into the scripts except the default of `usage_cache`.
3. Register the hook (it is safe to do this before the guard runs: without a pause file the hook does nothing):

   ```
   python3 -I ~/.claude/five-hour-guard/five-hour-guard-settings.py add --config ~/.claude/five-hour-guard/config.json
   python3 -I ~/.claude/five-hour-guard/five-hour-guard-settings.py check --config ~/.claude/five-hour-guard/config.json
   ```

   `add` and `remove` write a timestamped backup next to `settings.json` and then replace the file atomically. The
   temporary file and the backup are created readable by the owner only and get the mode of the original before any
   content is written. The rest of the file is kept as it is; a hook of another tool, also in the same group, stays (in
   a group of its own with its matcher). `add` twice changes nothing. `add` with another hook path replaces the entry in
   place (an entry that carries the marker, or one that `add` wrote for the same pause file, see below). `add` refuses paths that are not absolute, a hook or interpreter file that does not exist, an interpreter that is not
   executable or cannot run the hook (it is tried once: Python 3 with the standard library), a hook that does not hold a pause (`add` runs the entry it is about to write, through the shell, against a pause of its own (and, when no hook log is set, once more without `--log`, the shape that is installed then) in a private directory: the command is the one that is installed, with nothing added, apart from the paths of the pause and the log; the hook must keep holding for a moment, and exit 0 when the pause is removed), two of the pause file, hook log,
   `settings.json`, hook, interpreter, configuration file and the two scripts that are one file (exit 2). No command is analysed. The entry that `add` writes ends with the comment `# five-hour-guard-entry` (a comment to the shell, ignored by it), the marker; the tool takes a handler for the entry of the guard when its command ends with the marker after a blank (trailing blanks and new lines do not count; the same text in quotes or in the middle of a command, as data, is no marker, and so is one after a blank that a backslash escapes, `foo\ # five-hour-guard-entry`, where the shell reads the `#` as part of a word), or its command is word for word the one that `add` writes, or wrote in an earlier version, for the same pause file with a `five-hour-guard-hook.py` in another directory (an installation somewhere else, also without the marker), or holds the exact path of the hook (`--hook`, by default the hook next to the tool) as a whole word of the command (a blank or an operator of the shell on each side, or the same quote on both sides of it, so `hook.py+audit`, `x=hook.py` and `'hook.py'+audit` are other files, and so is `foo\ hook.py`, where a backslash makes the blank in front of the path part of the word; a quote that opens in front of the path and stays open holds the text of a command only after `-c`, `sh -c 'hook.py --pause-file p'`, so `printf '%s\n' "hook.py is data"` is data of another tool), which is how the entries that earlier versions of `add` wrote are found (`add` replaces them in place with the new form, so the hook runs once). A handler that has none of these is never replaced or removed, whatever its command does: another tool's `node --check hook.py.js`, `python3 --version hook`, `printf hook --pause-file p`, or an entry written by hand with another path and no marker. `check` says so when a command names the hook file but has no marker, and prints the entry to paste. So an entry that `add` wrote for this pause file is replaced in place also after the scripts moved to another directory, and the guard started from there takes it for its own entry instead of the hook of another tool that names its pause file. An entry written by hand, or one of another shape, whose hook path differs from the `--hook` of the `add` that follows is not found, and `add` appends a second entry: remove the old one first, or add the marker to it. `check` ends with status 1 also when an entry of the guard runs a hook or an interpreter that is missing (the command ends with status 0 then, so every call passes), and prints which one. A handler of another tool that holds the exact path of the hook, or the marker, as a word is taken for ours. The usage cache counts as a configured file also when `usage_cache` is left out (OMC's default file and its
   `.lock`). The
   entry has a `timeout` of 21600 s (`--timeout`, a finite number of at least 21600: a shorter one is refused, since Claude Code would cancel the hook during a long pause and the tool call would go on, and so is an integer too large for a float), longer than any window. A `settings.json` that is a symbolic link is
   written through: the file it points to is replaced, the link stays a link (the backup sits next to the link). When
   another program writes `settings.json` while the tool works (also while the backup is made), the tool reads it again
   once and then gives up (exit 2, nothing written); a change of the content, of the modification time or of the file mode counts, so a mode that another program tightened is kept. A write inside the instant between its last comparison and the
   rename cannot be told apart by any tool, since a rename has no compare-and-swap; run `check` after `add` to see the
   result. Without a `settings.json`, `add` creates it (the
   directory has to exist; mode 0600), `remove` has nothing to do and `check` reports "not installed" (exit 1). The
   default path is `$CLAUDE_CONFIG_DIR/settings.json` (blanks removed, a leading `~`, `~/` or `~\` expanded, as the guard and OMC do),
   else `~/.claude/settings.json`. Claude Code keeps the hook snapshot a session started with, so restart each session
   that is already running after `add` (a running session also keeps the entry after `remove` until it is restarted;
   without a pause file that costs nothing); only sessions started afterwards load the new entry.
4. Check the installation without waiting for a real limit (see "Try it").
5. Run the guard.

When the scripts replace those of an earlier version (one without the weekly modules):

1. Replace the hook file (`five-hour-guard-hook.py`) first and restart the guard only after that. A session keeps the
   hook it started with, so restart the sessions as well: a session still on the old hook lets a version 3 pause
   document through and is held by nothing while a weekly or bucket pause lasts.
2. Set `weekly_action` and `model_weekly_action` to `pause` when the modules are to pause also on an account that
   shows credits (see "Credits"): left out, each module turns to warning only as soon as the cache shows credit fields.
3. Going back to the earlier version: stop the guard and remove its pause file before the old guard starts. The old
   guard exits with status 2 on a version 3 file, and a service is not restarted after status 2, so nothing would pause
   until the file is removed by hand. The old guard reads a state file with the weekly keys and ignores them.
4. A program that reads the pause file or the state file of the guard (a `pause_command`, a wrapper around sessions)
   has to read version 3: the top-level `resume_at` of a version 3 document is the latest resume time of the pauses
   that hold every session, or of the bucket pauses while only they are in force, and the `pauses` list names each
   pause with its own resume time. While only the five-hour pause is in force the document is the one it always was.

### Run the guard

As an ordinary background process:

```
nohup python3 -I ~/.claude/five-hour-guard/five-hour-guard.py --config ~/.claude/five-hour-guard/config.json >/dev/null 2>&1 &
```

As a systemd user service on Linux: fill the three `@...@` values of `five-hour-guard.service` (they stand inside double quotes in the
`ExecStart` line, so a path with a space works; write a `%` of a path as `%%`), install it as
`~/.config/systemd/user/five-hour-guard.service`, then

```
systemctl --user daemon-reload
systemctl --user enable --now five-hour-guard.service
```

A user unit starts at login; `loginctl enable-linger <user>` starts it at boot. The unit restarts the guard on failure
but not on a configuration error (exit status 2). A user unit does not see `CLAUDE_CONFIG_DIR` of your login shell: with
a Claude Code configuration directory other than `~/.claude`, set `usage_cache` in the configuration file or uncomment
the `Environment=CLAUDE_CONFIG_DIR=` line of the unit.

### Try it

`--test-pause` writes a pause file for a few seconds without reading the usage cache or touching the state file, then
removes it (a stop before the end removes it at once; a removal that fails is tried five times and then reported as an error with exit status 1, the sessions being released when the file lapses). With `--test-only` only the sessions whose id starts with one of the given prefixes wait, so a try does not
stop your other sessions:

```
python3 -I ~/.claude/five-hour-guard/five-hour-guard.py --config ~/.claude/five-hour-guard/config.json --test-pause 20 --test-only <session id prefix>
```

While it runs, a tool call of that session (started after `add`) waits (the hook log shows `hold-start` and `hold-end` when `hook_log_file` is
set). The test refuses to start when the pause file already exists, and it removes the file at its end only when the file
is still its own. `--dry-run` runs one check and logs what the guard would do without writing anything:

```
python3 -I ~/.claude/five-hour-guard/five-hour-guard.py --config ~/.claude/five-hour-guard/config.json --dry-run
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `--config <file>` | `$OMC_FIVE_HOUR_GUARD_CONFIG` | configuration file |
| `--cache`, `--pause-file`, `--state`, `--log`, `--settings`, `--exclude` | from the file | the keys above (`--exclude` takes comma separated prefixes; `--settings ""` turns the hook entry check off) |
| `--threshold <percent>` | 97 | pause at or above this five-hour percentage; above 0 and at most 100 |
| `--resume-below <percent>` | threshold minus 10, but at least half the threshold | resume early when a fresh cache shows less; from 0 up to the threshold (a higher value would enter and leave the pause on alternate ticks). The default never falls to 0 or below, which no percentage can undercut (a threshold of 10 or below would otherwise never end a pause early); an explicit 0 turns the early resume off |
| `--weekly-pause` | off | watch the weekly limit too (configuration key `weekly_pause`) |
| `--weekly-threshold <percent>` | 99 when on | the threshold of the weekly module |
| `--weekly-resume-below <percent>` | threshold minus 10, at least half | the early resume cutoff of the weekly pause |
| `--weekly-action <pause\|warn>` | pause | what the weekly module does at its threshold |
| `--model-weekly-pause` | off | watch the weekly model buckets too (configuration key `model_weekly_pause`) |
| `--model-weekly-threshold <percent>` | 99 when on | the threshold of the buckets module |
| `--model-weekly-resume-below <percent>` | threshold minus 10, at least half | the early resume cutoff of a bucket pause |
| `--model-weekly-action <pause\|warn>` | pause | what the buckets module does at its threshold |
| `--max-age <seconds>` | 180 | data older than this is not acted on; at least 1 |
| `--margin <seconds>` | 150 | resume this long after the reset time; 0 to 1800 |
| `--interval <seconds>` | 30 | seconds between checks; at least 0.1 |
| `--heartbeat <seconds>` | 300, or twice `--interval` plus 1 s when that is more | validity of the pause file after each check, which is how long a dead guard keeps sessions waiting; from twice `--interval` plus 1 s (one missed check must not release the sessions, and a failed check takes time before the retry) up to 1800, so `--interval` is at most 899.5 (a longer interval is refused, as no heartbeat can cover it); the next check is scheduled from the start of the previous one |
| `--warn-every <seconds>` | 600 | at most one `WARNING` about the usage data, a hook command that is not read to its end or `pause_command` per this many seconds and kind; 0 for every check, up to 86400 |
| `--test-pause <seconds>` | off | hold sessions for a while, then release; up to 1800 |
| `--test-only <prefixes>` | all | with `--test-pause`: only sessions with these id prefixes |
| `--once` | off | one check, then exit without cleaning up a pause that check started (tests) |
| `--dry-run` | off | log what would happen and write nothing |

A configuration error (a missing required key, a wrong type, a number that is not finite or outside its range, a
directory of the pause or state file that is missing, a `pause_file` that is not absolute, a `pause_file` or `state_file` that is not a regular file (a directory), two configured files (`pause_file`, `state_file` and its `.lock`, `usage_cache`,
`log_file`, `settings_file`, the configuration file itself, the scripts of the guard, hook and settings tool, the hook, interpreter or other launching program and `--log` file named by the registered entry, the programs that the commands of other hooks run, and the lock files `<state_file>.lock`, `<pause_file>.lock` and `<usage_cache>.lock`) that are one file by path, symbolic link or hard link; the only pairs that may be one file are the bundled hook and the registered hook, an interpreter named by two entries, a program of another hook that is one of the programs above (the same interpreter), and a hook run directly, which is its own launcher by the same path: a hook that is a link to the interpreter, the entry module or another script of the guard is refused, and the wiring check reports the same collisions after the start)
exits with status 2. A state
file that does not have the shape the guard writes (times that are not positive or are more than 6 hours ahead included) is ignored: the guard starts without a pause. A file at `pause_file` is removed as a leftover only when it has the full shape the guard publishes (`v` 2, `paused` true, `pid`, `since`, `resume_at`, `valid_until`).

## Which sessions load the hook

Only a session that read the `settings.json` holding the entry when it started waits in the hook. The headless sessions
that OMC starts, factory chain links and `omc ralph afk`, pass `--setting-sources project,local` by default and so do
not load user-level hooks (`docs/REFERENCE.md`, "Headless factory and AFK settings"); with the default installation into
`~/.claude/settings.json` they go on issuing tool calls during a pause. To hold them either set
`OMC_AFK_INCLUDE_USER_SETTINGS=1` in the environment that launches OMC (the same document explains the trust this
asks for: user-level hooks then run in unattended sessions), or register the entry in the settings of the project with
`five-hour-guard-settings.py add --settings <project>/.claude/settings.local.json`.

## Session exceptions

`exclude` lists session id prefixes whose tool calls are never held. Use it for a session that has to stay able to
answer during a pause, for example the one in which you stop the guard. Without it a held session cannot run the command
that would release it. Prefixes are matched against the `session_id` that Claude Code puts in the hook event. A change
of `exclude` in the file takes effect when the guard is restarted (a call that is already held is released as soon as it reads the new pause document that excludes it). Sessions routed to another provider are never held
(see the table above).

## The weekly limit and the model buckets

Two further modules watch the weekly percentage the cache shows, both off by default (a plan or API key without the
weekly fields in the cache leaves them idle; OMC ships them off, so nothing changes for users who do not turn them on):

- **The weekly limit** (`weekly_pause`) treats the weekly percentage like the five-hour one: at or above
  `weekly_threshold` (99 by default), from a fresh cache, with a reset time up to seven days plus the margin ahead, it
  pauses every session until the reset time plus `--margin`, with the same session exceptions, the same other-provider
  rule and the same `pause_command` as the five-hour pause. It resumes early when a fresh cache shows less than
  `weekly_resume_below` (10 under the threshold, at least half of it), extends the pause while the cache still shows the
  threshold with a later reset time, and ends the pause on a stale cache at the resume time (fail-open). A reset time
  more than seven days plus the margin ahead is not believed (`weekly-reset-too-far`); one that is missing or lies in
  the past gives no pause either. Each is said once per `--warn-every` seconds (`weekly-reset-missing`,
  `weekly-reset-past`), so a pause that cannot begin leaves a trace. The cache is fresh by its own age and source: a
  plan without a five-hour window, whose cache has no `fiveHourPercent`, gets its weekly pause all the same.
- **The weekly model buckets** (`model_weekly_pause`) watch the weekly percentage of the Sonnet family, of the Opus
  family and of every entry of `scopedWeeklyBuckets` (for example Fable). Each bucket pauses independently: a bucket
  pause holds only the sessions whose current model belongs to that bucket, decided per tool call by the hook from the
  model of the last assistant entry of the transcript the hook event names (read from the tail of the file only). The
  bucket belongs to the session when the bucket id or family, as text, is contained in the model id; `claude-fable-5`
  belongs to a bucket whose id or family is Fable. A model that cannot be determined (no transcript or a transcript
  that cannot be read, no assistant entry with a model, `<synthetic>`) is held by nothing: the hook errs open. The last
  assistant entry decides, also when it is a long one (the hook reads the tail of the transcript in growing pieces, up to
  4 MiB; a longer entry is not found). A bucket pause does not run `pause_command`. While only bucket pauses are in
  force, the top-level `resume_at` of the pause file is the latest bucket resume time (the pauses that hold every
  session set it whenever one is in force): a program that reads that field, for example one started by
  `pause_command`, never runs then and sees only the pauses that hold every session. A bucket pauses only from a fresh
  cache, and the same three warnings exist per bucket (`model-weekly-reset-missing`, `model-weekly-reset-past`,
  `model-weekly-reset-too-far`).

Several pauses run side by side: every pause (five-hour, weekly, a model bucket) has its own percent and its own resume
time and ends on its own, and each survives a restart of the guard. While only the five-hour pause is in force the pause
file is the document of one pause it has always been (version 2, the same fields); a weekly or bucket pause in force
makes the file a version 3 document that carries a `pauses` list. A hook that reads version 3 documents (this one)
judges every entry on its own; a hook of an earlier version of this guard reads version 2 only and lets every call
through a version 3 file, which holds nobody for longer than the five-hour pause ever held. A guard of an earlier
version does not start with a version 3 file: going back to it means removing the pause file first (see "Install",
replacing the scripts of an earlier version).

At its threshold a module with `weekly_action` or `model_weekly_action` of `warn` only logs a `WARNING` (limited by
`--warn-every` like every warning) and holds nothing. A pause that is in force is not entered again at every tick. A
pause stored while its module was on, or while its action was `pause`, ends at the first tick in the usual order (the
state first, then the pause file) when the guard runs with that module off or set to `warn`: that is the way to let the
sessions go, also across a restart. The guard logs the weekly and bucket values of the reading at
start (`USAGE: ...`), at every threshold crossing (`THRESHOLD: ...`) and at every resume (each `RESUMED` line of these
modules ends with the values of the reading it is based on, `; read: ...`); `--dry-run` says what the modules would
pause (`[dry run] weekly ...`, `[dry run] model bucket ...`) and writes nothing. Where a weekly or bucket pause
begins it also writes a copy of the usage cache it read next to its log (or next to the state file where no log is set),
rotated to the newest 40 files, with the fields that identify the credentials (credentialIdentity, the token hash and
the like) removed.

### Credits

When the usage cache shows credits (the `extraUsage...` or `enterprise...` fields are present), an account may pay for
its usage beyond the subscription with credits that another person can consume. Then a module whose action was not set
explicitly only warns at its threshold, saying why in its log (`weekly-credits`, `model-weekly-credits`), and holds
nothing; an explicit `weekly_action` or `model_weekly_action` of `pause` wins over this. The same ends a pause that is
already in force: a fresh cache that shows credits, with the action not set explicitly, ends a stored weekly or bucket
pause at the next tick. An account without the weekly
fields in the cache (an API key, another plan, another provider) leaves the modules idle, with one `WARNING`
(`weekly-no-data`, `model-weekly-no-data`) per `--warn-every` seconds, like the five-hour one.

The pause outlasts the hook timeout: the hook cannot hold a call longer than the `timeout` of its entry in
`settings.json` (21600 s as the settings tool writes it), because Claude Code cancels a hook that runs longer. A weekly
pause easily lasts days, so the version 3 document carries `hold_cap`, the smallest timeout of the hook entries the
guard checks: the hook stops holding that many seconds before its own timeout (`hold-capped` in the hook log), lets the
call through, and the next tool call of the session waits again. The price: with a pause longer than the hook timeout a
session performs one tool call per such cycle, and the pause holds the sessions only while their tool calls keep
arriving. The guard never raises the timeout of the entry; the [hooks documentation](https://code.claude.com/docs/en/hooks)
(read on 2026-11-28, field `timeout`) sets no upper bound on it: the settings tool refuses values below 21600 s and
writes whatever larger value it is given.

## Other work during a pause

The hook holds the tool calls of the sessions that load it. Work that spends the same window outside those sessions (a pool of
background workers, a scheduled job) goes on unless you stop it yourself. `pause_command` is the way to do that, off unless
you set it:

```json
"pause_command": ["/opt/tools/hold-workers", "--pool", "nightly"]
```

The list is the program (an absolute path of an executable file) and its arguments; no shell reads it. On Windows the program is a file the system starts on its own (an `.exe`): no launcher is read out of the shebang line of a script there, so a command in Node names `node.exe` and carries the script as its first argument. The guard starts it when a
pause begins, once the pause file is published (also after a restart that finds a stored pause), with a pipe as its standard input, and expects it to keep running
and to hold whatever it holds. The pipe is closed when the pause is over, when the guard stops, and by the system when the guard
dies in any way, so a program that ends at the end of its input never outlives the guard's pause. A program that is still running
5 seconds after that is terminated, and killed 5 seconds later; only the process the guard started is signalled, so a program that
starts others ends them itself. The guard ends the program also when the state file cannot be written at the end of a pause: the pause
file is then not renewed and the sessions are released when it lapses. A program that ends while the pause lasts is started again at the next check
(`WARNING (pause-command-ended)`), and one that cannot be started is `WARNING (pause-command)`: neither stops the pause. The first
start in a pause is logged as `pause_command started`; a later start in the same pause is `WARNING (pause-command-started)`, limited by
`--warn-every` like the other warnings. Its output goes to the output of the guard. No word of the list may be a file the guard writes (the pause file may be named, to be read).
`--dry-run` and `--test-pause` do not run it. A configuration with a `pause_command` that is not such a list stops the guard at start
(exit status 2).

### The pool of provider workers

A pool of provider workers on one profile (`omc team`, provider tasks) starts a new session only while the profile has a free
session slot (`limits.maxSessions`, the `slots/` directory of the state, see docs/PROVIDER-WORKERS.md). When `pause_command`
runs the slot holder that ships with the provider scripts, the guard blocks that pool for the pause:

```json
"pause_command": ["/opt/oh-my-claudecode/scripts/provider/provider-slot-hold.cjs"]
```

On Windows the holder is named the same way, with `node.exe` as the program, because a `.cjs` file is not a program the system starts on its own:

```json
"pause_command": ["C:\\Program Files\\nodejs\\node.exe", "C:\\opt\\oh-my-claudecode\\scripts\\provider\\provider-slot-hold.cjs"]
```

The holder takes every free slot, one atomic step per slot under the lock of the slot module (no look-then-take), marks the
pause in the slot directory (one `.pause-<pid>` per holder, written at its start and removed at its release) and keeps the
pool full with one pass every 200 ms while it runs: no start finds a free slot during the pause, a launcher or a worker
wrapper waits out `limits.slotWaitMs` and aborts, and `provider-task start` refuses with exit 3 (its read-only check reads
the same markers). The mark, not the race against the passes of the holder, is what keeps the pool held: while the mark of
a holder stands, the slot module refuses a slot to every regular taker, also when a running session frees one between two
passes (a start whose polling wins that race would take the freed capacity and keep it until its provider exits). One file
per holder, so the claim of a second holder never replaces the marker of a live first one. A holder is exempt while its own
marker stands; the mark of a holder that died without its release is removed by the next start like a slot of a dead owner.
A free-slot check
that runs in parallel (a status read) holds a slot for a moment, but cannot take one away for good. At the end of its input
(the pause is over, the guard is stopped, the guard died) the holder releases exactly the slots it took; the slots of
running sessions and of other holders stay. A signal (`SIGTERM`, `SIGINT`, `SIGHUP`) that reaches only the holder releases
its slots and ends it, so the guard runs it again while the pause lasts. A holder that dies with its slots unlocks the
pool by itself: the dead pid makes the next start remove them and the mark. The profile of the pool comes from the
environment of the holder (`OMC_PROVIDER_PROFILES_FILE`, `OMC_PROVIDER_PROFILE`,
`OMC_PROVIDER_STATE_DIR`, `OMC_PROVIDER_MAX_SESSIONS`), like with every provider tool; the examples name the files of the command as the absolute paths that the configuration needs.

## Order of events when a pause begins and ends

A pause begins in this order: after the checks of the pause path and of the programs of the settings, the guard
checks the hook entry (the hold cap it reads goes into a version 3 pause file), writes the state file (the durable state
first), then publishes the pause file, and only then logs the `THRESHOLD` line of the entry and starts `pause_command`
(started before the state is written again without the kept line: the command waits for no write). The pause file
precedes its `THRESHOLD` line, so whoever reads the line (a supervisor that relays it) sees a pause already in force;
when the state or the pause file cannot be written at the entry, nothing is stored or published and the line is not
logged then: the entry keeps the line in the state, and the first tick that stores and publishes the pause announces it
(a pause that leaves before any publication succeeded is announced by no line), so a supervisor never misses the
threshold of a pause the file holds.
The line comes out once: after the announcement the state is written again without the kept line (that write is tried a
few times before the run returns, so a transient failure does not leave the line stored for the next run to announce
again), so a restart, or a supervisor that runs the guard again with --once while the pause lasts, never sees the same
entry twice. The usage
snapshot that a model bucket entry keeps beside the log is written before the state file and the pause file, so a pause
whose first write or publication failed still carries the snapshot of the reading that entered it when a later tick
publishes it.

The guard writes the state file (unpaused) first and removes the pause file after. If the state cannot be written, nothing changes: the pause stays in force and the next check tries again. If the pause file cannot be removed after the state was written, the removal is retried at every check and, after a restart, as a leftover (a start that cannot remove it stops with status 1 and is started again by the service manager). An entry line a leaving pause kept for a write that failed is dropped with the leave, from the memory and from the state the leave writes: a later pause of the same kind never announces it. A line whose pause did block calls (the run was killed between the publication and the announcement, and the leave is the first thing a restart or the stop does) says the `THRESHOLD` line before the `RESUMED` line of the leave. The leave says those lines before it writes the state that drops them, so a stop cannot fall between the state write and the saying: a stop after the saying leaves the line stored, and the next leave says it again (a supervisor may see a threshold twice after such a stop, never not at all). Which lines did block calls is decided per line from the pause document the file holds at the leave: a pause that never got published is in no document, so while another pause (or nothing) holds the file its kept line leaves with no line, as before, even though the file is in force for that other pause.
The document proves a line by the identity of the pause instance: the kind, the id of a bucket and the `since` of its entry, which the state keeps with the line (a version 2 file proves the five-hour pause by its own `since`). An entry the document still holds for a pause of the same kind and id that has already left (its leave could not renew the file) is no proof for the line of the later pause: that one never blocked calls, so it leaves with no line.
(A line that a guard before per-pause identity kept, an entry without a `since` in the state, is proved the same way: through the `since` that its pause carries in the state the leave drops it from, which a version 2 file names at the top level and a version 3 entry names; a document from that time names no per-pause `since`, and there the kind and the id of the entry are the proof, as they were then.)
A line the guard keeps when it loads the state is one the pause it names backs: the loaded state must hold a pause of the same kind and id, so a leftover of an older build that kept the line past its pause (the state holds no pause of its kind and id, or none the guard believes) is dropped at the load, and a later pause of the same kind announces no line of a pause that never blocked calls.

## Stop and emergency release

- Stop the guard: send SIGTERM (`kill <pid>`, or `systemctl --user stop five-hour-guard.service`). It removes the pause
  file and exits, and the waiting tool calls continue. Until you start it again the guard does not protect the limit; a
  restart brings the pause back from the first fresh reading of the cache.
- Run the stop command from a terminal outside the held sessions: in a held session the command itself waits.
- Removing the pause file by hand lets the sessions go for one check at most: a running guard writes it again on the
  next tick. It helps when the guard is dead, and then the sessions are released after `--heartbeat` seconds anyway.
- Remove the hook entry:

  ```
  python3 -I ~/.claude/five-hour-guard/five-hour-guard-settings.py remove --config ~/.claude/five-hour-guard/config.json
  ```

## Limits

- The percentage comes from the cache, which is as fresh as the status line or the `omc wait` daemon makes it: a pause
  can start up to a poll interval and a check interval late, and the window can reach the limit before the guard acts.
- A session stops spending at its next tool call, after at most one more model response: the hook is asked before a tool call, not before a
  request, so a prompt that Claude answers without calling a tool is not held (no `PreToolUse` event fires for it). The guard does not hold
  the prompt of the user either: a hook on `UserPromptSubmit` would keep every prompt unsent for as long as it waits.
- The pause ends at the reset time plus `--margin`, or earlier when the cache shows a lower percentage. A cache that is
  stale at that moment ends the pause at `resume_at` (fail-open).
- Not checked: whether the OMC status line keeps refreshing the usage cache while every session waits in the hook. The
  early resume and the extension of a pause need a fresh cache; a running `omc wait` keeps it fresh in any case.
- A limit whose values the usage cache does not show gives no pause (a known blindness): the API can deny requests with
  "You've hit your weekly limit" while the cache still shows, say, a weekly percentage of 63 and no bucket for the model
  of the session, and no module can act on data it does not have.
- The weekly modules are off by default; on, they act only on what the cache shows. The hook reads the model of the
  session from the tail of the transcript: a transcript the session has not written (or has written somewhere the hook
  cannot read) is held by no bucket pause.
- The unit file is Linux only. The scripts' tests run on Linux and macOS (CI; on macOS with Bash 5 from Homebrew, the Bash 3.2 of `/bin/bash` and zsh are not tested); the Windows job is informational, see Requirements and platforms.
- A bare program name that a command runs with a relative PATH it sets after a `cd` into a directory that does not exist is decided by the
  directories of the guard, not by those of the command. When that name is also a system program (such as `audit` on macOS), the guard can
  let such a command through (fail-open). This is a known limit of the tool, not fixed here.

## False alarms

The guard refuses to write its state, pause or log file when any word of the command of another hook (any event, or the status
line) in `settings.json` names that file, because it cannot know what a command does with a word: a program that the command runs
could be replaced by the next write. The rule is deliberately wide. It does not tell what any word of the command means, so no interpreter, wrapper or option is
missed, and the price is false alarms: a command that only names the file as a plain argument (`tail -n 5 /opt/guard/guard.log`), as the value
after `=` (`--output=/opt/guard/guard.log`, `FOO=/opt/guard/guard.log cmd`), inside a quoted word (`sh -c 'echo /opt/guard/guard.log'`), or as the text after
`printf` or `env --help`, is refused like a program would be. A word without a directory part is also looked for in each directory that another word of the same command names, so a file of the guard named like a bare word of a command that names that directory (`cd /opt/hooks; ls`, `tail -n 5 /opt/hooks`) is matched too; where such a word stands in a simple command that runs something, the rule on bare words below applies to it. Where the command does not move its working directory to a place that is not known (no `-C`, `--directory` or `--chdir` option in front of the word that the simple command runs whose target is not an existing absolute directory, and no glued or abbreviated form of such an option (`-C/abs`, `--ch`); an option whose target is an existing absolute directory moves to it, as in `env -C DIR prog`; an option of that kind in the run of options that directly follows the word the scan takes for the program is no known move; `env -u NAME -C DIR prog` is a known move where DIR is an existing absolute directory, since NAME, the operand of -u, is no program name (takes_operand): the program is prog and `-C DIR` stands in front of it; the operand of the program and what follows it is an argument, so `env python3 ./audit --chdir DIR` moves nothing), where the wrappers that the scan knows are `exec`, `command`, `env`, `time` and `nohup` (after the word it is an argument of the program, `python3 ./audit --chdir /tmp`, and so is a `cd` that is only an argument, `echo cd`; with another wrapper, `nice -n 5 env -C DIR ./audit`, the scan keeps the directory of the session as a candidate and a false alarm is possible), and no simple command that runs `cd` or `pushd` before it in the same chain of commands, where every word before it is a plain simple command: the scan takes a `cd` as a move only then. The commands before it are joined by `;`, by a new line (also `;` followed by a new line, and `&&` followed by one) or by `&&`, and a `&&` counts only after a known `cd`, so `cd a && cd b && make` moves to `b` while `true && cd D` moves nothing. A shell keyword in any simple command of the command (`if`, `then`, `case`, `esac`, `while`, `function`, `time`, `!` and the like), a brace, a parenthesis, `|`, `||`, `|&` or `&` anywhere before the `cd`, and a token that holds an operator character next to a word (`)&&`, `|(`) make the `cd` unknown; and the text from the start of the command to the operand of the `cd` must be plain: only words of the characters `A-Za-z0-9_./=:,+@%~-`, blanks, new lines and the connectors `&&` and `;`. A quote, a backslash, `$`, a backquote, `#`, a brace, a parenthesis, a redirection, `|`, a `&` other than in `&&`, `*`, `?`, `[`, `]` or any other character there makes the `cd` unknown (`echo ';'; cd /opt/hooks; ./audit`, `cd "$DIR"; ./audit`, and a comment on the line above `cd /opt/hooks; ./audit`, as `echo x # note`); a blank or a new line between the operand and what follows leaves the operand whole, but a character glued to the operand that is not plain text makes the `cd` unknown, as the scan cannot tell where the operand ends (`cd /opt/hooks>f`, `cd /opt/hooks"x"`). Otherwise the `cd` moves nothing that is known, so `cd /opt/hooks && cd /missing; ./audit` takes the move back, and so do `true && { cd /opt/hooks; }; ./audit`, `(false)&& { cd /opt/hooks; }; ./audit` and `echo | cd /opt/hooks; ./audit`. The `cd` itself is a simple command with one operand, a literal, and at most the options `-L`, `-P` and `--` before it (`-e` and `-@` are left out: bash takes them only where the system has them): any other option, or a word after the operand, fails the `cd` and moves nothing; a `cd` or `pushd` with two operands, one in front of `env`, `nohup` or `exec`, and `pushd -n` move nothing; a `cd` with a redirection in front of it (`>/dev/null cd /opt/hooks`) or one that `command -v` names does not count either, nor does one after a quoted or escaped operator character that stands alone (`echo ';' cd /opt/hooks; ./audit`, which the lexer reads as an operator), and in a command with a `while`, `until`, `for` or `select` loop no `cd` counts and a bare name is looked up on no known PATH, as the loop runs its text again; `popd` and `builtin` take the move back where they stand, and `eval`, `source`, `.`, a function, a trap, an alias, a `()` or `( )`, and a program with a variable, a brace, a backquote or a glob pattern (`$CMD`, `{cd,dir}`, `c?d`) stop every `cd` of the command from counting, as the scan does not read what they run; a here-document (`<<`, not `<<<`) stops every `cd` of the command from counting, and a bare name in it is looked up on no known PATH: its text is read as words, so a file that the text names is still found, but the shell does not run that text as the commands it looks like; a here-document whose text holds a quote that is not closed makes the command not read to its end): a `cd` in a subshell, before a pipe, in the background or before `||` moves nothing after it, as `(cd /tmp); python3 ./audit` shows, a `cd` that stands after `then`, `else`, `elif`, `do` or `case` moves nothing either, and so does one after a shell keyword of any kind (`{ case x in a) cd /tmp;; esac; }`, `if case x in a) cd /tmp; esac; then :; fi` are refused), since it may not run (`if false; then cd /tmp; fi; python3 ./audit` runs the file of the directory of the session; a false alarm where the branch runs), a directory that is only an argument, `python3 ./audit /opt/hooks`, is no move, and neither is a `cd`, `pushd` or `-C` whose target the scan cannot know, `cd "$DIR/other"; ./audit` with `DIR` only in the session, nor one whose target is a relative path, `cd child; ./audit` or `env -C child ./audit` (it is run from a directory that is not known, so only an absolute target moves), which also takes back an earlier move, `cd /opt/hooks; cd child; ./audit`: the path is then also checked against the directory of the session, and a false alarm is possible), a relative path (`./audit`, `sub/audit`) and a word without a directory part that stands in a simple command that runs something (the word after assignments, keywords and `exec`, `command`, `env`, `time` or `nohup` with their options is the program; any other bare word may be an operand that another wrapper runs, `timeout 5 audit`, `nice -n 5 audit`, `sudo audit`, so every bare word counts, and `echo audit` or `python3 audit` with the name of a file of the guard is a false alarm too) and no `PATH=` word in front of the program in its own simple command (`PATH=dir true; audit` gives `true` that PATH, not `audit`, and in `audit PATH=/safe` the word after the program is an argument, no PATH), no PATH that stands alone (`PATH=dir; audit`) and no `env` of `settings.json` gives a PATH, and no PATH is known after `eval`, `source`, `.`, `builtin`, a program with a variable, a `for` or `select` loop, `wait` or a bare `PATH` word, or a word that sets a name with a parameter (`declare "$R=bin"`), and in a command with a function, a trap, an alias or a here-document a bare name is looked up on no known PATH at all (their code runs at a later point than its place in the text) (when one does, a program is looked up in the directories of that PATH: a file of the guard that does not exist yet in one of them is refused, and an existing one is a collision, also in a directory of the PATH of the guard or one that the command names; a PATH that is not known where the command runs is refused: a relative entry that no `cd`, `pushd`, `-C`, `--directory` or `--chdir` to an existing directory in the same chain moves to (`cd /missing; PATH=bin audit`); a relative entry after such a move is joined to that directory and also read as written, so an entry with `..` under a directory reached through a link (`cd LINK; PATH=../bin audit`) is checked both ways, a `~` entry, a component with a variable that nothing gives a value to, `PATH=$DIR:$PATH audit` with `DIR` only in the session, or `PATH=/x:$PATH audit` where no `env` of `settings.json` and no assignment before it gives a PATH: that `$PATH` is the one the session has, not the one of the guard; `env -i`, `env -u`, `env -`, `env --ignore-environment`, `env --unset` and `exec -c` clear the PATH of `settings.json`, and a `PATH=` word in front of them goes with it (one behind them, `env -i PATH=dir audit`, counts), and `command -p` searches the default PATH, so a bare name that matches a file of the guard is refused). What the shell has from outside the command is not read: a function, an alias or a trap that the session defines, a `CDPATH`, a PATH that a login shell sets from its profile, and a directory that is removed or loses its permissions between the scan and the run. A command that runs such a thing can run a file of the guard that the scan does not see. A restricted shell is one more such thing: where the shell that runs the command is restricted, it may refuse a `cd` that the scan takes as a move, so a relative path after that `cd` is checked against a directory the shell does not enter. The scan reads `set -r` as plain words and does not follow the restricted mode it may switch on. A relative path with a directory part that does not exist yet, `cd DIR; ./bin/audit` with the file of the guard at `DIR/bin/audit`, is not refused by the scan either. The way out is an absolute path, a `cd` or a `PATH` in the command or in the `env` of `settings.json` that the scan reads, or own names for the files of the guard (below). Such a command does not stop the guard: see "A command that is not read to its end". Where a word names such a file in a command that is read to its end, the guard does not start (a path named at the start, exit 2)
or stops writing to that file and logs the collision with the name of the file and "program of another hook". A program word that is a brace expansion (`audit{1,2}`, `{audit,x}`) or a glob pattern (`a?dit`), with a PATH of its own command, counts for every name it can have: a file of the guard that does not exist yet in a PATH directory before it refuses the start (status 2, "comes before the program") and every write, and the file that exists there is the program of another hook. A program that the scan cannot name (a parameter that only the session gives, `$CMD`, or more brace expansions than the scan reads) is refused more widely: every file of the guard that does not exist yet in a directory of that PATH refuses the start and every write, whatever its name, and the command is not read to its end; a file that exists there is then no collision, it is protected as in any command that is not read to its end. A program whose name the scan knows, behind a PATH that is partly not known, wherever its unknown part stands (`PATH=$FHG_UNSET_DIR:/opt/hooks audit`), is refused as a file of the guard of that name that does not exist yet in a directory before the first directory where a file of that name exists; then every file of the guard that does not exist yet in one of the PATH directories is refused too, and the command is not read to its end. Where no such file is there, the command is only not read to its end, and the other files of the guard are not refused for it.
The hook entry of the guard itself is read the same way: a word of its command that the entry the guard generates does not have (a hook, interpreter or log of another path) is a file it names, which may not be a file of the guard; the way out is the entry that `add` writes without `--hook`, `--python` or `--hook-log` of other paths. The log of the entry is protected too, for an entry that carries the marker: the guard reads the words after `-I` or `--hook` (the hook), `exec` or `--python` (the interpreter) and `--log` in it, and refuses to start, or to publish a pause, when the log is the hook or interpreter of that entry, any other word of the entry that names a file (a script given by position, an argument), or a file of the guard; a hand-written entry without the marker is not read this way (its words are protected like any other command), and `check` warns that no entry has the marker. A command that the guard cannot read to its end (more than 65536 characters, 4096 words, 4096 named files (a pattern counts the files it matches), quoted commands nested three levels deep, or one of the constructs below) does not stop the guard: see "A command that is not read to its end".
Only the files that the guard writes are protected this way: the state, pause and log files and the lock files of the state and pause files. The settings file, the configuration file and the usage cache (with its lock), which many hooks name and the guard only reads, do not stop the guard when the command of another hook names them.

The rules above refuse in doubt. A bare name of a file of the guard is refused where the command leaves the PATH of its program unknown, even when nothing moves: a `cd` with a redirection in front of it (`cd /opt/hooks >/dev/null; PATH=bin audit`), a redirection or a `||` in an earlier simple command (`make >log 2>&1; cd /dir; PATH=bin audit` loses the `cd`, which it could keep: the redirection moves no directory, the rule reads only the operators of the words), an `enable` word, a `.` or a `()` word in the command (`cd /opt/hooks; find . -name x; PATH=bin audit`), a program given by a parameter (`$HOME/bin/tool`), `export PATH`, a `-C` option after the program of a wrapper (`nohup git -C repo pull`), a `for`, `while`, `until` or `select` word, and a `cd` that the rule above makes unknown, because a quoted or escaped operator character, `$`, `#` or another character that is not plain comes before it or in its operand, which the scan does not tell from an operator (`echo ';'; cd /opt/hooks; PATH=bin audit`, `sed 's/\(a\)/\1/'; cd /opt/hooks; PATH=bin audit`). That is the price of the rule: such a `cd` moves no known directory, even where the quote is no operator for the shell. This applies only to a command with a word equal to the name of a file of the guard. The refusal is the one of a command that is not read to its end: at start it stops the guard only when the state or the pause file holds text that the guard does not write; the way out is to give the guard files other names.

Every directory of the PATH that a command gives its program is checked for a file of the guard, in every form that gives it: a `PATH=` word in front of the program (`PATH=/opt/hooks:/usr/bin audit`), a standalone assignment before it (`PATH=/opt/hooks:/usr/bin; audit`), `export PATH=...`, several assignments in turn, and a `PATH=$PATH:dir` or `PATH=dir:$PATH` after a PATH that is given before it. A file of the guard that exists in one of those directories is the program of that name (a collision, refused as above); one that does not exist yet is refused where that directory comes before the program of that name, since the session would run the file of the guard once it is there: the guard does not start (status 2), and it writes nothing to that path. The command is then not read to its end from that word on, and every file of the guard that does not exist yet in one of its PATH directories is refused as well. A directory after the program is no refusal, because the program is found first. A brace in an entry (`export PATH=/opt/{a,b}:/usr/bin; audit`) names entries that the shell makes and the scan does not read, so that PATH is not known. An empty entry is the working directory of the session: after a `cd` it is the directory that the cd names, and where no cd is known the PATH is not known. A `$PATH` that no PATH gives before it (`PATH=$PATH:/opt/hooks; audit`) is the PATH of the session, which the guard does not have, so that PATH is not known and a bare name of a file of the guard is refused.

A command with no PATH of its own looks up its program on the PATH of the guard process. This is a stated assumption: the guard takes the PATH of its own process for the PATH of the session that runs the hooks, which it cannot check (a service manager or another shell may give the session another PATH). So a program whose name is that of a file of the guard is refused (status 2, "comes before the program") where a directory of that PATH holds that file, existing or not. Where the program has the name of a file of the guard and no directory of that PATH holds one, the command is not read to its end. The assumption narrows the gap for these commands; it does not close it, and a session with another PATH is not covered.

The default path of the system is the list that `command -p` searches, and that a program is searched in when `env -i`, `env -` or `env -u PATH` clears the PATH and no PATH follows (a name with a parameter, `env -u "$V"`, may be PATH and counts too, so the default path is searched next to the PATH the command gives, which stays a candidate: `PATH=DIR env -u "$V" audit` searches DIR and the default path; `PATH=DIR env -u PATH audit` searches only the default path). Cost: when the name is another variable, DIR is still searched and a file of the guard absent there refuses the start; the scan does not know the value of the parameter, so it keeps both candidates). The guard reads it with `os.confstr('CS_PATH')` and adds the entries of `os.defpath`, `/usr/local/bin`, `/usr/bin` and `/bin`, so that the list is the same where confstr gives a different value (the C library of some systems searches `/usr/local/bin` too). Where confstr is missing or fails (Windows), the PATH of this process is added instead, and the scan does not raise: a command it cannot read is an entry of its own. For `command -p audit` the program is looked up on that list only; a PATH word in front of `command -p` does not change it. For a word after `command -p` that runs its operand (`command -p env audit`), the list is the PATH the command gives, with the default path added. A `-p` that is not directly after `command` is the option of another program: `time -p command audit` looks `audit` up on the PATH the command gives, with no default path added. `exec -c` and `env -u NAME` for another name clear nothing the lookup uses: the program is looked up on the PATH that the command gives, as bash and `env` do.

What this costs, exactly. A command of another hook that the scan cannot read to its end refuses a file of the guard that does not exist yet, in two cases. (a) The file's name is in the text of the command, as in `$(echo /opt/hooks/audit)`: the file is refused where it is, as UNRESOLVED_PATH. (b) The file lies in a directory of the PATH of this process or of the default path of the system: a program of that name may run from there. The second case is the costly one, because the guard's own pause, state and log files, and its lock files, are usually absent at the start, so any unreadable command whose text is not known to be harmless, while such a directory is on the PATH of the process or on the default path, refuses the start and every write until the file exists. The guard starts once that file exists and holds nothing else than what it writes, or once the unreadable command is removed or shortened. A program or an argument that is only a parameter (`"$HOOK" arg`, `sudo "$TOOL"`, `jq . "$AUDIT"`) names no file of the guard by its name, and it leaves the command not read to its end; a file of the guard that does not exist yet in a directory of the list that the command searches for that word is still refused there, as in case (b). A word with a fixed name at the end (`$DIR/audit`, `${DIR}audit`, `./audit` after an unknown cd) refuses the absent file of that name, as in the paragraph below.

A program whose name the scan knows, behind a PATH that holds an entry the scan does not know (`PATH=$DIR:/usr/bin audit`, with DIR set only by the session), refuses an absent file of the guard that has that name in any directory, as UNRESOLVED_PATH: the entry may be the directory of that file. A PATH that is fully known keeps the earlier result and refuses nothing by name: `command -p audit`, an absolute PATH such as `PATH=/usr/bin:/opt/x audit`, and `sudo env PATH=/usr/bin audit` are such PATHs. The same holds for an operand of a wrapper that is given a PATH after it (`sudo env PATH=$DIR:/usr/bin audit`), and for a program path that is a pattern (`/opt/hooks/audit?`), and for a pattern that a wrapper takes as its operand (`timeout 5 /opt/hooks/audit?`, `timeout 5 $DIR/audit?`): an absent file of the guard that the pattern matches may sort first in the shell's expansion, so it is refused as a name the command may give, the same way for the program and for the operand. A bare glob (`audit?`, with no directory part) is expanded by the shell in the working directory of the hook before the PATH lookup, so an absent file of the guard that it matches in that directory is refused as a name the command may give (UNRESOLVED_PATH): where the directory is not known, a matching file of the guard in any directory is refused, whether it exists or not (the shell expands the glob to an existing file too). A `-C` or `--chdir` option does not name that directory: it moves the program, and the expansion runs before the program starts, so `env -C DIR audit?` refuses like an unknown directory. A cd before a glob program does not count either (a glob program makes the cd of its command unknown), so `cd DIR; audit?` refuses the same way. A glob that is an operand of a wrapper (`cd DIR; timeout 5 audit?`) is expanded in the directory of a known cd, and then only a matching file in that directory is refused. A program that is only a parameter, on a PATH with an unknown entry (`PATH=$DIR:/usr/bin "$CMD"`), keeps the earlier rule (UNSCANNED and the directories of the lookup list), and is named in the list of what is not covered.

A bare name that `source` or `.` runs (`source audit`, `. audit`, `builtin source audit`) is looked up by bash on the PATH and then in the working directory of the shell (sourcepath; the scan does not read POSIX mode, so the working directory is always searched). The PATH part is the rule above. The working directory is checked as a bare glob is: where a cd right before the command names a literal absolute directory, an absent file of the guard of that name there is refused (UNRESOLVED_PATH, status 2, "may name"); where that directory is not known, a file of the guard of that name in any directory is refused, whether it exists or not. A glob operand of `source` or `.` (`source audit?`) gets the same check, since the shell expands it in the working directory first. A cd does not name the directory where a loop, a function, a trap or an alias stands anywhere in the command, or where `eval`, `source`, `.`, `enable` or a program the scan cannot read stands before the command (any of them may have moved the shell), so the command is refused where a file of the guard has the name. A name with a directory part (`./audit`) follows the rules of a relative path, and a name that is no file of the guard is no refusal.

A word of a command that the scan cannot read to its end, which names a file of the guard by a path that only the session knows (`$DIR/audit`, `${DIR}audit`, `./audit` after a cd that is not known), or by a name in the text of a command substitution (`$(echo /opt/hooks/audit)`), refuses an absent file of the guard that matches its last part, as UNRESOLVED_PATH, where that last part has fixed text after its last parameter (the text is taken as written, not expanded; a parameter before the text stands for any text, so `${DIR}audit` names every file that ends in audit). A last part that ends with a parameter (`"$AUDIT"`, `$DIR/au$SUFFIX`) names no file here. The value that the session gives such a word may be a pattern or a relative path (`./audit?` as the value of `$FHG_COMMAND`): the shell expands it in the working directory of the hook, which the guard does not know, so an absent file of the guard that the pattern matches there is not refused, as for `"$AUDIT"`.

Not covered: a command that the scan cannot read at all may run a file of the guard by a path that is absent, where the path is built only from the session and its name is not in the text of the command (`$(printf %s%s /opt/au dit)`, `$(cat file)`); a function, an alias or a trap that the session defines outside the command; a CDPATH of the session; a restricted shell, which may refuse a cd that the scan takes as a move (the scan reads `set -r` as plain words, not as a mode change); a PATH that a login shell sets from its profile; a directory that is removed or loses its permissions between the scan and the run; a relative path with a directory part that does not exist yet; PATH values set inside a loop body are read only up to the loop (loops make bare names unknown, so this is refused); a program whose only name is a parameter, on a PATH with an unknown entry (`PATH=$DIR:/usr/bin "$CMD"`), where the guard refuses no absent file of the guard by a name (the name is the session's and is not known here), so a file of the guard named after the value that the session gives the parameter may be run from an entry the scan does not read; the -P option of BSD and macOS env, which gives a list of directories that the program is looked up in: the scan reads its operand as an operand, so a file of the guard in such a directory is no refusal; the time cost of very long commands with many PATH assignments.

On a PATH that is known here, every word after the program is a name the program may have: a word with no directory part that is no option and no redirection target is looked up on that PATH, as the operand that a wrapper runs from it (`PATH=/opt/hooks:/usr/bin timeout 5 audit` and `PATH=/opt/hooks setsid audit` look for audit in /opt/hooks) or as an argument that runs nothing (`PATH=/opt/hooks:/usr/bin echo audit` looks for audit there too). This costs false alarms: such a command is refused where a file of the guard with that name does not exist yet in a directory of that PATH before the first directory that holds a file of that name (status 2, "comes before the program"), and a file that exists there is a collision, as before. Where no file of the guard stands in front of that name, the word is an operand again: it is refused (status 2, "not read to its end"), because the session may run the word from its working directory, unless a file of that name in a directory of the command is a file of the guard, which is then a collision, as before. A pattern argument (`*`, `?`, `[`) is matched with each file of the guard on that PATH, and a file of the guard that matches it there refuses the start even when it exists; an argument with a parameter that nothing gives a value to (`"$FILE"`) refuses every file of the guard that does not exist yet in a directory of that PATH. Without a PATH that is known here (none, or one that is not known: a relative entry where nothing moved, a `~` entry, a brace in an entry, or a parameter that nothing gives a value to), the words after a wrapper of the following list are names too, as before: `env`, `nohup`, `exec`, `command`, `time`, `timeout`, `sudo`, `nice`, `xargs`, `stdbuf` and `ionice`. A redirection target after such a word is no name (`{env,x} audit > out`: `out` is not one). A PATH that a word after such a wrapper gives (`sudo env PATH=/opt/hooks audit`, `timeout 5 env PATH=/opt/hooks audit`, `nice PATH=/opt/hooks audit`) is the PATH of that operand, which the scan does not read: it is searched as a PATH that is not known, so a file of the guard that does not exist yet in one of its directories refuses the start, and the command is not read to its end. That list is closed for a PATH that is not known. A wrapper that is not on it (`setsid`, `doas`, `flock`, `chrt`, `taskset`, `unbuffer`, `strace`, `watch`) with no PATH of its own runs its operand from the PATH of the session, which the scan does not know. The guard looks up `setsid audit` on no PATH it knows: the command is only not read to its end. So a file of the guard named audit that does not exist yet in a directory of the session PATH is not refused, and an existing file that holds other text stops the start, because the command is not read to its end. This is a known gap: the assumption above does not reach an operand of such a wrapper, so the gap stays open.

A PATH that a `{ ...; }` group sets holds after its `}` unless a pipe or `&` follows the group: then the group runs in a subshell, and the words after it see the PATH that they had before the group.

A word of digits is the descriptor of a redirection only when it is glued to the `<` or `>` after it, unquoted, with a blank, an operator or the start of the command in front of it (`2>&1 audit`, `12>out`). A number with a blank before its operator (`2 > out`, `2 >out`), or a quoted or escaped one (`'2'>out`), is the program of its command (`2` or `12`), which the PATH of the session may find, so a file of the guard with that name is refused where that PATH is not known. A number that a `$'...'` quote gives is a word, as the shell reads it (`$'\x32'>out` runs the program `2`); a `2>` elsewhere in the same command is a descriptor as before.

The way out is to give the guard paths of its own that no other hook command names: set `state_file`, `pause_file` and `log_file` in
the configuration file to files with names used by nothing else (for example `guard-own.state`, `guard-own.pause` and
`guard-own.log` in a directory of the guard), and register the hook entry with `add` for that pause file. The alarm ends at the next
tick.

A command with a command substitution (a dollar sign and a parenthesis, or a backtick), an arithmetic expansion (`$((...))`, or the old `$[...]` of Bash) or a special parameter without braces (`$?`, `$$`, `$!`, `$#`, `$*`, `$@`, `$-`: the status of the last command, the PID of the shell, the PID of the last job, the number of arguments, the arguments, the options of the shell) outside single quotes and not after a backslash, with a control sequence (a backslash and `c`) in a Bash quote `$'...'`, or with an apostrophe or a double quote in the pattern of a cutting form (`${NAME%pattern}`, `%%`, `#`, `##`, as in `"${A%'.py'}"`, where the shell removes the quotes of the pattern) or with a parameter in that pattern that nothing gives a value to (`"${A%$B}"` where the command and the `env` of `settings.json` give no `B`: the session may have it, and what is cut is not known), or with an extended glob pattern outside quotes (`@(a|b)`, `?(a)`, `*(a)`, `+(a)` or `!(a)`, which Bash expands where `extglob` is on: `bash -O extglob`, `shopt -s extglob` on an earlier line, `BASHOPTS` in the environment; it is refused where the option is off as well, where Bash gives a syntax error, and a false alarm is such text as an unquoted argument or in a quoted command, `sh -c 'echo +(x)'`; a quoted pattern is text), or with the name of a shell option that changes what a glob pattern matches (`nocaseglob`, `dotglob` or `globstar`, which `bash -O nocaseglob`, `shopt -s dotglob` or `BASHOPTS` turn on; the name anywhere in the text is enough, so is a value of `BASHOPTS` in the `env` of `settings.json` that names one of them, for every command, and a false alarm is such text as an argument), or with a builtin that assigns to a variable it is given by name (`printf -v NAME`, `read`, `let`, `mapfile`, `readarray`, `getopts`, and `declare`, `typeset` or `local` with `-n`: what the variable holds afterwards is known only to the shell that runs it; a false alarm is such a command that does not touch a variable the scan needs), or with an append assignment (`NAME+=value` at the start of a word outside quotes, which adds to the value that NAME has: `A=/x/audit; A+=.py; python3 "$A"` runs `/x/audit.py`; a false alarm is such text as an argument, `echo a+=b`), or with a parameter expansion that the scan does not model (a replacement `${NAME/x/y}` or `${NAME//x/y}`, a change of case `${NAME^}` or `${NAME,}`, a transformation `${NAME@Q}`, an indirection `${!NAME}`, a slice `${NAME:1:2}`, an array `${NAME[0]}`; the plain `${NAME}`, `${#NAME}` and the operators `-`, `=`, `+`, `?`, `%` and `#` are modeled, and braces without a dollar are no expansion) is a command that is not read to its end too. These ten, and the conditional one that follows, are the only exceptions to the rule that a variable that nobody knows is no reason to refuse and stays as written: a variable to which the `env` of `settings.json` and the command give no value at that place (an assignment in front of a command, `A=x cmd` or `env A=x cmd`, is that command's alone, so `FHG_S=.old true; python3 audit$FHG_S` runs `audit`, and `unset A` takes a name away; an assignment that stands alone, or one after `export`, `declare`, `typeset`, `readonly` or `local`, holds from the next word on, but only where the shell has made it, that is when its simple command stands first or after `;` or a new line and no pipe or `&` follows it, so `"$A"; A=/x` runs the `A` of the session and `A=/x; "$A"` does not, and so do `false && A=/x; "$A"`, `(A=/x); "$A"`, `A=/x | cat; "$A"` and `A=/x & "$A"` (an assignment after `&&` is read as not made, which is a false alarm when the command in front of it succeeds), and `unset A` takes the name away from the next command on; `${A:=x}` holds from the word after it, on the same condition; the operators around the command are read, and so are the words `then`, `else`, `elif`, `do` and `case`, but no reachability and no other word of control flow: from the first of them on no assignment settles a name, because the branch or the loop body may not run and the command does not tell where it ends, so `if false; then A=/x; fi; "$A"` and `case x in y) A=/x;; esac; "$A"` run the `A` of the session, and an assignment after the `fi` or `done` that closes the branch counts as not made too (a false alarm when it is made; an assignment before the branch still counts), while functions and groups in braces are not read; a quoted command gets the assignments of its own simple command; what the guard has in its own environment does not count: it stays one more candidate, because the session may have none or another value, as a session of another profile has another `HOME` for `$HOME` and a leading `~`) makes the command one that is not read to its end when it is the whole word, or when what follows it in the word ends the path of the state, pause or log file or of one of their locks (`"$AUDIT"`, `$DIR/audit`, and `"${AUDIT:-/tmp/x}"` too: a default, assigning or error operator, `-`, `:-`, `=`, `:=`, `?` or `:?`, does not settle the name, since the shell uses the value that the session has), and the word is read as before when something else follows it (`"$CLAUDE_PROJECT_DIR"/tools/x.sh`, `"${CLAUDE_PLUGIN_ROOT:-x}"/scripts/y.mjs`); the way out is an absolute path, a `cd` in the command, a value in the `env` of `settings.json` or own names for the files of the guard. The result of a program, of an arithmetic expression, of a control sequence, of a pattern whose quotes the shell removes, of an extended glob pattern, of a shell option that changes what a pattern matches or of an expansion that the scan does not model cannot be known to the scan, and it can name a file (`python3 "/dir/a$((1+1))"` runs `/dir/a2`), so a file of the guard that such a result names would be replaced without a warning, while an ordinary variable that the guard does not know is left as it is, because hooks often use variables that the guard cannot know. These ten do not depend on the paths of the guard, so own files do not end them: removing the construct from the command of the hook (compute the path in a script, or write it out) brings the full protection back. The same holds for the text of a quoted word that is read as a command (`sh -c '...'`), also where it is single-quoted in the command around it and has a blank.

### A command that is not read to its end

The guard still pauses and renews its pause. What such a command names is not known, so while one is in `settings.json` the guard
writes a file of its own (the state file, the pause file, the log) only where it takes that to destroy nothing of somebody else: where nothing
is at the path, where an empty file is (not at the pause file path: an empty file there is no pause document and is left), or where the file holds what the guard writes there (a pause document, a stored state,
or in the log a first line that starts with the time the way the guard logs it; the log is looked at before every line then). A file that does not exist yet is not written where its path lies in a directory of the PATH of this process or of the default path of the system while such a command is there, since that command may run a program of that name from there (refused, as a file of the guard in a PATH directory). Anything else, a symbolic link too, is left as it is: a state or pause file that holds something
else stops the guard at start (exit status 2, "... is not read to its end"), and after the start every write to it is refused with
an `ERROR` that names the command; a log file with other text is not appended to (the notice goes to stdout). The guard says which
command it could not read in `WARNING (hook-unread)`, at start and then at most once per `--warn-every` seconds; a command read once
counts until the guard is restarted. The programs that the other commands name stay protected as above, and so do the hook,
interpreter and log of the entry that `add` writes.

The price of this compromise: the guard judges a file by what it holds, not by who wrote it, so it can change a file that such a
command names. Cases of that, not necessarily all of them:

- a file that does not exist yet at the path of the state file, pause file or log is created there, unless a command of settings.json would run a program of that name from a PATH directory before its program, or a command that is not read to its end may run one from the PATH of this process or from the default path of the system, or may name it by a path that only the session knows (refused, see the PATH rules above);
- an empty file at the state file path is replaced, also an empty executable file that a command of settings.json runs as its program (a stub made with `touch audit; chmod +x audit`, where the state file is `audit`), which then fails where it did nothing before; an empty file at the log path is appended to;
- at the state file path every JSON object with a boolean `paused` (and, where it has `since` or `resume_at`, a number or `null`
  there) counts as a stored state: the guard writes its own state over it, and other keys of the object can be lost;
- at the pause file path every JSON object with `v` 2, `paused` true, an integer `pid` and numbers `since`, `resume_at` and
  `valid_until` counts as a pause document: it can be replaced or removed with whatever else it holds;
- a log whose first line starts with a date and time written as the guard writes them (`YYYY-MM-DD HH:MM:SS `) is appended to,
  whatever follows.

Give the guard files of its own, in a directory that no hook uses, to avoid these.

## Relation to `omc wait`

`omc wait` (`src/features/rate-limit-wait/`) works after the limit is reached: it reads the same usage values, treats
100 % as limited, looks for tmux and herdr panes that show the limit screen, and resumes them when the window resets.
The guard works before the limit: at 97 % it makes the sessions wait, so they do not reach the limit screen. The two do
not write each other's files and do not need each other. With both on, `omc wait` has nothing to do as long as the guard
keeps the window below 100 %, and it still resumes panes that did hit the limit. The `omc wait` daemon also keeps the
usage cache fresh, which helps where no status line renders.

## Tests

```
npx vitest run tests/tools/five-hour-guard.test.ts tests/tools/five-hour-guard-settings.test.ts
```

The tests run the scripts with `python3 -I` on a fake usage cache, a fake pause file and a copy of `settings.json` in
a temporary directory; `HOME` and `CLAUDE_CONFIG_DIR` point there too, so nothing outside it is read or written. In CI
the tests fail when `python3` is missing.

The macOS tests run in their own workflow, `.github/workflows/five-hour-guard-macos.yml`, on pull requests and on pushes
to `dev` and `main` only when the tool, its test files, the provider slot scripts the tests run, the test runner
configuration, the lockfile or that workflow change, and on manual dispatch once the workflow is on the default branch.

The Windows tests run in `.github/workflows/five-hour-guard-windows.yml` on push and on pull requests to `main` and `dev`, and on manual dispatch. Its paths filter is the macOS filter without `package-lock.json`, which is dropped on purpose. The job is informational: it is not a required check, so a failing test shows as a red check without blocking a merge. The job allows 60 minutes: the tests start a `bash` and a `python3` for most of them, and windows-2022 had run for 28 minutes without finishing the suite (the macOS job needs 17 to 30 minutes); a 30 minute limit cut the run at the end of the suite, which reads as a failure of the job.

The weekly limit and the model buckets are tested on real data from `tests/tools/five-hour-guard-golden/`: the usage
cache of one morning of an account that had hit its weekly limit (with the field that identifies the credentials
removed), six files derived from it in which only percentages or credit fields differ, and two real API denials of
that morning which document a known blindness (a limit the cache does not show gives no pause). The dates of these
files are shifted to the day of the run, so the distances to their reset times stay what they were; the README of the
directory says what each file is.
