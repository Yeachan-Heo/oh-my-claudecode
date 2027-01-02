# omc event-watch

`omc event-watch` watches git repositories, tmux panes, GitHub, the public GitHub
status page and websocket subscriptions, and sends one notification per change
through the notification platforms in `.omc-config.json`.

It is off unless `OMC_EVENT_WATCH=1` is set. Without it the command exits with
code 1 and starts no process. For `omc` commands run in a terminal, a value in your shell wins over settings.json; for a service, only settings.json counts.

## Usage

```sh
OMC_EVENT_WATCH=1 omc event-watch                      # foreground, watches the current git repository
OMC_EVENT_WATCH=1 omc event-watch --git ~/src/app --gh owner/app --gh-status
OMC_EVENT_WATCH=1 omc event-watch start                # detached daemon
OMC_EVENT_WATCH=1 omc event-watch status
OMC_EVENT_WATCH=1 omc event-watch stop
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--git <repo>` | current directory | git repository to watch; repeatable |
| `--interval <seconds>` | `15` | polling interval for git and tmux |
| `--gh <owner/repo>` | off | poll pull requests and workflow runs with the `gh` CLI |
| `--gh-status` | off | poll the public GitHub status page every five minutes |
| `--stale-min <minutes>` | `10` | minutes a tmux pane may stay unchanged before `tmux-stale` |
| `--deploy-drift <checkout>` | off | compare a checkout with the plugin registered in `installed_plugins.json` every five minutes |
| `--foreground` | off | with `start`, run in the foreground instead of detaching |

## Events

| Event | Source | Fires when |
| --- | --- | --- |
| `git-commit` | git | HEAD moves; the detail is the short sha and the subject (first 120 characters) |
| `git-branch` | git | the checked-out branch changes |
| `tmux-stale` | tmux | a pane's tail is unchanged for `--stale-min` minutes (once per stable period) |
| `tmux-keyword` | tmux | a line that was not in the previous sample of the pane contains a word from `eventWatch.tmux.keywords` |
| `github-pr` | gh or webhook | a pull request changes state (`OPEN`, `CLOSED`, `MERGED`) |
| `github-run` | gh or webhook | a workflow run changes state or completes |
| `github-status` | status page | the status of the `GitHub Actions` component changes |
| `ws-event` | websocket | a subscription frame passes its filter and the adapter returns an event |
| `deploy-drift` | checkout and `installed_plugins.json` | the registered plugin and the checkout differ in version, or in commit when the versions are equal |

The first observation of a repository or tmux pane only sets its baseline;
nothing is sent for it. The first successful read of a repository's pull
request list sets the pull request baseline, and a pull request number first
seen after that is sent as `github-pr`. Git state is kept between restarts, so
a restart without new commits sends nothing. A repository's stored state moves
past an event that a platform sent or that was delivered before (its id was
already sent). An event that no platform sent keeps the stored state, so it is
observed again on the next pass. This holds for git, tmux, github-pr, github-run,
github-status and deploy-drift events, which their observers read again. A websocket
frame that no platform sent is not read again, because the server sends each frame
once. A webhook delivery that no platform sent is not repeated either, since GitHub
does not redeliver a delivery it has had answered; with `--gh` set, the polling
observer can still report the change on its next pass.

Each event has a stable id (for example `gh:owner/repo:pr:7:MERGED`). An id is
sent once: the polling observer and the webhook listener share the same id
register, so a change seen by both is notified once. The id carries what makes
the event new: a pull request that is closed or merged carries its closing time,
an open pull request that was closed before carries the time it was opened
again, and a workflow run carries the start of its attempt
(`gh:owner/repo:run:<id>:started:<startedAt>:<state>`). `startedAt` comes from
`gh run list` and `gh run view`, and from `run_started_at` in the webhook, so a
re-run of a finished run is a new event. A websocket frame takes the id its
adapter prints (`ws:<subscription>:<id>`); a frame without an id is sent once
per identical frame within 60 seconds, and its id carries the time. Tmux keyword
lines are every new line of the pane sample, so a line that leaves the sample
and comes back is sent again. A line that no platform sent is reported again on
a later sample. Token-shaped values in
tmux lines and commit subjects are masked before they leave the process.

## GitHub

Polling uses the `gh` CLI with the account it is logged in to. If `gh` is
missing or not logged in, the first poll fails and the command exits with code 1
and one line of explanation. Later poll failures are logged and polling
continues at the next interval.

Webhooks: when `omc factory listen` runs with `OMC_EVENT_WATCH=1`, a verified
`pull_request` or `workflow_run` delivery for a whitelisted repository is also
reported as `github-pr` or `github-run`, with the same id the polling observer
would use. Only the `opened`, `reopened` and `closed` actions of `pull_request`
are reported, and the answer to GitHub does not wait for the notification. A
`reopened` delivery takes the pull request's `updated_at` as its reopening time.
The polling observer takes `updatedAt` at its poll, so the two ids can differ
when a comment lands between them; that gives two notifications, not none.

## Rules that start an agent

`omc event-rules` saves rules that match GitHub events, starts a Claude session for
each matching event, and previews the recent events each rule would match. Rules are
stored in `rules.json` in the `event-watch/` folder of the global OMC state directory.

A rule runs only when it is on and a watcher runs it:

- `enable` starts a detached watcher that runs only the rules, unless a watcher is
  already running. A running service counts (see Running as a service), so `enable`
  starts no second process. `omc event-watch start` runs the rules too, next to the
  watchers above.
- The watcher reads the rules file every minute. It starts the sessions that are due
  and never waits for one to end.
- A rule with `--session` is not run by the watcher. The watcher writes each matching event
  to the inbox of that session instead; see Rules that resume a session.
- A watcher started before rules existed runs none. `enable` still turns the rule on,
  then exits with code 1 and asks you to restart the watcher: `OMC_EVENT_WATCH=1 omc event-watch stop`,
  then `OMC_EVENT_WATCH=1 omc event-watch start --rules-only` (Windows: the cmd and PowerShell forms).
- `omc event-watch start`, `omc event-watch start --foreground` and `omc event-watch` with
  no action replace a rules-only watcher. They stop it, wait up to 10 seconds for it to
  exit, and then run the full watcher. They refuse while a rule session runs or its copy
  is being made; try again once `omc event-rules runs` shows that session as finished. They
  also refuse when `rule-runs.jsonl` cannot be read, and name the file and the reason; the
  rules-only watcher keeps running. Under a service (`OMC_SERVICE=1`), a refusal because a
  rule session runs exits with code 76 instead of 1, so the service waits 30 seconds and tries
  again without counting a failure; the other refusals still exit with code 1.
- When `disable` or `remove` leaves no rule on, a rules-only watcher is stopped. While a
  rule session runs, it stays, and the command that stops it is printed. That includes a
  session an earlier watcher left open, until its time limit passes. A watcher that also runs
  the watchers is left alone.
- A restarted watcher needs no `enable`: the rules stay on, and the journal
  (`rule-runs.jsonl`) holds the runs and waiting events, so the watcher carries on from them.
  To restart a rules-only watcher, for example after an update, run `OMC_EVENT_WATCH=1 omc
  event-watch stop` and then `OMC_EVENT_WATCH=1 omc event-watch start --rules-only`. Do not
  disable and enable the rule to restart it: `disable` clears `enabledAt` and the next `enable`
  stamps a new one, so events from before that moment are not run. Enabling a rule that is
  already on keeps its `enabledAt`.

`add`, `test` and `enable` need `OMC_EVENT_WATCH=1` (exactly `1`). `list`, `runs`,
`disable` and `remove` work without it.

```sh
OMC_EVENT_WATCH=1 omc event-rules add fix-ci --repo acme/shop --on ci-failed \
  --prompt "CI failed on acme/shop. Find the cause and write it down." --new --max-usd 2
OMC_EVENT_WATCH=1 omc event-rules test fix-ci
OMC_EVENT_WATCH=1 omc event-rules enable fix-ci
omc event-rules list
omc event-rules runs fix-ci
```

`add` saves the rule off. `test` lists the recent events the rule matches and saves
nothing. `enable` turns the rule on and prints `rule fix-ci is on; the background
watcher runs it`.

| Command | Needs `OMC_EVENT_WATCH=1` | Does |
| --- | --- | --- |
| `add <name>` | yes | saves a rule, always off |
| `test <name>` | yes | prints the recent events with `would run` or `skipped`; saves nothing |
| `enable <name>` | yes | refuses a `--session` rule and a `--pr` that is already merged; checks `gh`, turns the rule on, stores `enabledAt` and starts a rules-only watcher when none runs |
| `list` | no | lists the saved rules with their state, target and `runs today`; an enabled rule shows its repository's last read error, or that no watcher runs it, and the command that starts a rules-only one |
| `runs [name]` | no | lists the last 20 runs, or those of one rule, matched by its id (a rule added again under the same name shows only its own runs) |
| `disable <name>` | no | turns the rule off and clears `enabledAt`; a session already running goes on |
| `remove <name>` | no | deletes the rule, an unreadable one too, and the messages of the rule that wait in session inboxes |

A rule name is lowercase letters, digits and dashes, starts with a letter and is at
most 40 characters long.

### Events and filters

`--on` takes one of these events. `add` refuses a filter that does not apply to the
event.

| Event | Matches | Filters that apply |
| --- | --- | --- |
| `pr-merged` | a pull request that was merged | `--pr`, `--author`, `--label`, `--branch`, `--title` |
| `ci-passed` | a commit and branch whose combined check result is `SUCCESS` | `--author`, `--branch`, `--title` |
| `ci-failed` | a commit and branch whose combined check result is `FAILURE` or `ERROR` | `--author`, `--branch`, `--title` |
| `issue-opened` | an issue that was opened; pull requests are not issues | `--author`, `--label`, `--title` |

- `--pr <n>`: a positive whole number, the pull request number.
- `--author <login>`: the author of the pull request or issue. For CI, the login of
  the run's actor.
- `--label <name>`: a label on the pull request or issue. CI events have no labels.
- `--branch <name>`: for `pr-merged`, the branch the pull request was merged into. For
  CI, the branch of the run; a run with no branch never matches.
- `--title <text>`: a part of the title. For CI, the display title of the run.

Logins, labels and title text ignore case. Branch names do not.

### Targets

Exactly one of `--session` or `--new` is required.

- `--session <id>` stores the session that receives the events. `--session current` reads
  `CLAUDE_CODE_SESSION_ID`, which Claude Code sets. A session rule refuses `--cwd`,
  `--access`, `--max-usd`, `--model` and `--allow-command`.
- `--new` stores a target for a new session: the directory from `--cwd` (default: the
  current directory, stored as an absolute path), the spending limit per run from
  `--max-usd` (required, a positive number), an optional `--model`, and the claude
  binary found at `add` time. `add` fails when no usable claude binary is found
  (`OMC_PROVIDER_CLAUDE_BIN` or `profile.claudeBinary`).
- `--access read|edit` (`--new` only; default `read`). With `edit`, the directory must
  have a git remote whose address is `--repo`; `origin` wins when several match, and
  `add` fails without one. `edit` on `issue-opened` also needs `--author`, since anyone
  can open an issue. `edit` needs git 2.31 or newer: an edit session turns git hooks off
  with a setting that git reads from 2.31, and an older git would run the hooks of the
  event's commit. `add` fails with the version it found.
- `--allow-command <cmd>` (`--access edit` only; repeatable), for example
  `--allow-command 'npm ci' --allow-command 'npm test'`. At most 10 commands, each at
  most 120 characters, made only of letters, digits, spaces and `_ . : / = % @ -`,
  and starting with a letter. Quotes, `;`, `|`, `&`, `$`, `,` and parentheses are
  refused. With `edit`, `add` prints a notice of what the agent may do, with the
  commands listed. When commands are allowed, the notice also says that a script an
  allowed command starts can do anything your account can, including `git push` and
  `gh pr comment`.

### Limits

`add` checks these:

- `--prompt <text>` or `--prompt-file <file>`, exactly one. At most 8000 characters
  with `--new`, 4000 with `--session`.
- `--max-runs-per-day <n>`: 1 to 100, default 10.
- `--max-usd <n>`: a positive number, required with `--new`.

`--max-runs-per-day` and `--max-usd` are enforced when a run starts; see Limits of a run.

### Sessions

Each run of a `--new` rule starts `claude -p` once with the rule's prompt. The event follows in an
untrusted envelope: its kind, number, title (at most 200 characters), author, branch
and URL.

| | `read` | `edit` |
| --- | --- | --- |
| Directory | the `--cwd` directory | a new git worktree at the event's commit |
| Tools | Read, Grep, Glob and Bash (see the list below) | All built-in tools (see the list below) |
| Turns | 30 | 50 |
| Permission mode | `dontAsk`: anything that would prompt is refused | `acceptEdits`: edits and filesystem commands outside the worktree are refused |

- Without a prompt, a session runs:
  - `read`: Read, Grep and Glob anywhere, since they are pre-approved by name. Bash only
    for `gh pr view`, `gh pr diff`, `gh issue view` and `gh run view`, and the read-only
    commands that Claude Code runs without asking (`ls`, `cat`, `echo`, `grep`, `find`,
    `wc`, `diff`, `stat`, `du`, read-only `git`, and the like) on paths in `--cwd`. Any
    other command is refused.
  - `edit`: reads, file edits and the read-only commands above in the worktree. In
    `acceptEdits` mode also `mkdir`, `touch`, `rm`, `rmdir`, `mv`, `cp` and `sed` on paths
    in the worktree; `rm` on a critical path still asks and is refused. Bash is pre-approved
    for `git add`, `git commit -m` (a prefix rule: it does not limit the arguments after
    `-m`), the four `gh` reads and each `--allow-command`. Other built-in tools are not
    pre-approved.
- `read` runs in the `--cwd` directory, but its Read, Grep and Glob tools are not
  limited to it: they can open any file your user account can read.
- `edit` works on a copy. The event's commit is checked out in a new worktree at
  `<state>/event-watch/worktrees/<rule>-<run8>` on branch `omc-event/<rule>-<run8>`.
  An issue has no commit, so its copy is the remote's `HEAD`. The worktree stays after
  the run, because its result is in it. A copy of a run that did not start is removed,
  with its branch. The prompt asks the session to read `CLAUDE.md`
  and `AGENTS.md` in the working directory first, if they exist.
- Both kinds of session run with no MCP servers, no user or project settings and no slash
  commands. An edit session also runs with git hooks off, because the hooks of the event's
  commit must not run.
- Pushing and commenting on GitHub are not pre-approved, and `--allow-command` does not
  make a command a sandbox. An allowed command runs whatever its program does: `npm test`
  runs the `test` script of the worktree's `package.json`, which the session can edit, and
  that script can run anything your user account can, including `git push` and
  `gh pr comment`. The worktree is the event's commit, so its scripts can come from a pull
  request author. Allow a command only when you trust what it runs.

### Rules that resume a session

A rule with `--session` starts no process. For each matching event the watcher writes a
message to `event-watch/inbox/<session-id>.json` and then records the event as `delivered`,
so a written message is not written again. A failed write is tried again at the next tick,
and each failed try writes an `undelivered` row. After the third failed try the event is
closed, and one notice is sent: `Rule <name> failed for <subject>: the message for session
<id> was not written: <reason>. Details: omc event-rules runs`. No message is written for a
rule that is off or was removed. The message starts with `[omc event rule <name>] The user set this rule. Do the following now:`, then the
rule's prompt (at most 4000 characters), then the event in an untrusted envelope. The hooks
do not cut the message. Only the user's own session gets messages: a subagent or a team
worker does not.

The session receives a message in one of three ways. The message is removed only once the
session has it:

- After a tool call, the tool result carries the message.
- At `SessionStart`, a resumed session shows the message once.
- While the session is idle, its Stop hook wakes the session with the message. One message
  goes into each wake, and there is at most one wake a minute.

The session must run with `OMC_EVENT_WATCH=1` in its environment. Without it, its hooks read
no inbox and its Stop hook does not wait for messages. With neither `OMC_EVENT_WATCH=1` nor
`OMC_PR_WATCH=1`, the Stop hook `pr-watch-wake.mjs` starts no child process: `run.cjs`, which
Claude Code starts for it, exits at once.

After each turn, the Stop hook of a session that has a rule with `--session` for it, enabled
or not, waits for messages. It also waits while a message is waiting. The wait ends 43 140
seconds (11 hours 59 minutes) after the hook starts. The hook's timeout in `hooks/hooks.json`
is 43 200 seconds (12 hours), so the hook ends on its own first. A session with no such rule
and no waiting message is not waited for: its hook exits at once. A later turn's Stop hook
replaces the wait of an earlier one, so a session listens for 11 hours 59 minutes after its
last turn ends. A session that adds its rule with `--session current` listens from the end of
that turn, before `enable`.

`/clear` starts a new session with a new session id. The rule keeps the old id, so the new
session gets no messages. Remove the rule and add it again with `--session current` in the
new session.

A message that waits for 2 minutes while its session is not listening gets one notice, sent
only when a notification platform is set:
`Rule <name>: <event>. The session is not listening; it gets this at its next prompt.`
`omc event-rules list` shows `waiting for the session: N` for the rule, and a line that says the
session is not listening when messages wait and no wait runs.

### Limits of a run

- At most 2 sessions run at once, counting the live runs an earlier watcher left open.
  Due events wait until a slot is free. A waiting event is written to the journal as
  `waiting`, so a restart keeps it. If it is still waiting 24 hours after the event, it
  expires, and a notice is sent.
- `--max-runs-per-day` counts, for each rule, the runs opened today (local day) that are
  running or ended `ok`, `failed`, `stopped` or `unknown`. Runs that did not start and
  cancelled runs do not count.
- `--max-usd` is passed to claude as its budget for the run (`--max-budget-usd`).
- A run still going after 60 minutes is stopped and fails with `timed out after 60 min`.
- Only events from after `enabledAt`, and no older than 24 hours, start a run.
- When a repository's events are read again after more than 24 hours without a successful
  read (a sleeping laptop, a long gh login failure), the time from that last read up to 24
  hours ago is a gap. It starts from the first enabled rule of the repository, if that is
  later. Events in the gap start no run. The watcher records a `gap` row and sends one notice:
  `GitHub events of <repo> between <from> and <to> were not read. Matching events of that time
  start no rule session. Details: omc event-rules runs`.
- A CI result counts only when a second read at least 60 seconds later gives the same
  result. A commit and branch runs once per result: a change from failed to passed runs
  again.
- When the session cannot start (the copy fails or claude does not spawn), the run ends as
  `not-started` with the reason, its copy is removed, and the event goes back to the queue. A
  later tick tries it again with a new copy and a new run. The third `not-started` run closes
  the event: it is not tried again, and a notice is sent. A `not-started` run does not count
  against `--max-runs-per-day`.
- A failed, timed out or `unknown` run sends a notice when a notification platform is set:
  `Rule <name> failed for #12: <reason>. Details: omc event-rules runs`. A run stopped
  with the watcher sends none. A run of an earlier watcher that the next watcher times out
  (`timed out after 60 min`) sends one; a run of an earlier watcher whose session is gone ends as
  `unknown` and sends one too.
- When GitHub cannot be read (gh missing, not logged in, or an API error), the watcher
  keeps running. The reason goes to `event-watch/rule-status.json`, and `list` shows it.
- A watcher started with `--gh` is different: when gh is later logged out or removed, its
  poll fails fatally, the watcher exits with code 1, and its rule sessions are stopped.
  Their runs end as `stopped` and send no notice.
- When one read cannot hold all events, the watcher records `truncated` at most once per
  24 hours for each repository and event kind. `runs` shows it as `More events than one
  read can hold; older ones were skipped.`
- A `copying` row marks the event as taken: no other watcher starts it while the run is open,
  however long the copy takes. If the watcher stops or crashes during the copy, the run ends as
  `cancelled`, and the event is free for the next watcher. The watcher writes a `spawning` row
  right before it starts claude, and a `started` row once claude has spawned. From the
  `spawning` row on, the event is not run again after a restart, even if claude never got to
  start: a run whose watcher is lost at that point ends as `unknown`, with the reason
  `may not have started; it is not run again`.
- `disable` does not stop a session that is running.
- Stopping the watcher (`omc event-watch stop`) ends its sessions. On Linux and macOS:
  SIGTERM first, then SIGKILL after 5 seconds. On Windows, the watcher's process tree,
  sessions included, is ended at once. Their runs end as `stopped`; a run that was still
  copying ends as `cancelled`, and one whose `spawning` row was written ends as `unknown`.
- A watcher that stops without closing its runs (a crash, a power loss, SIGKILL) leaves
  them open. The next watcher settles them by the table under States and ends. A run whose
  session is still alive counts against the 2 sessions until it is 60 minutes old; then the
  session is killed and the run fails with `timed out after 60 min` and a notice is sent. A
  run whose session is gone ends as `unknown`, and a notice is sent. A run that was still copying ends as
  `cancelled`; its copy and branch stay on disk.

### States and ends

An event is `open` while one of its runs has no end, and `closed` for good when that run
ends `ok`, `failed`, `stopped` or `unknown`, after its third `not-started` run, when it
expires, when its message is written to the inbox of a session, or after its third failed write of
that message (see Rules that resume a session). Otherwise it is free. A `waiting` event is free; it stays in the journal until it
starts or expires.

A run goes through these rows: `copying` (the copy is made), `spawning` (claude is about to
start), `started` (claude has started), and `done` with its end. From the queue or `waiting`,
an event can expire. A `copying` run ends as `cancelled`, when its event is closed or its rule
is turned off meanwhile, or as `not-started`, when the copy fails; both leave the event free.
A `spawning` run ends as `not-started` when claude does not spawn, or as `unknown` when its
watcher is lost. If the `spawning` row cannot be written, the run ends as `cancelled` and the
try is not used.

| End | Claude started | Event | Counts toward `--max-runs-per-day` | Notice |
| --- | --- | --- | --- | --- |
| `ok` | yes | closed | yes | no |
| `failed` | yes | closed | yes | yes |
| `stopped` | yes | closed | yes | no |
| `unknown` | maybe | closed | yes | yes |
| `not-started` | no | free; closed after the third | no | after the third |
| `cancelled` | no | free | no | no |

A run whose watcher is gone is settled by the next watcher. A watcher counts as gone when its
process is dead. When its state cannot be read, the run waits 61 minutes after its last write
first.

| Phase | Claude | Result |
| --- | --- | --- |
| `copying` | - | `cancelled` |
| `spawning` | - | `unknown`, `may not have started; it is not run again` |
| `started` | gone | `unknown`, and a notice is sent |
| `started`, under 60 minutes | running or unknown | nothing; the session keeps its place |
| `started`, 60 minutes or more | running | session killed, `failed`, `timed out after 60 min` |
| `started`, 60 minutes or more | unknown | no signal; `unknown` with the reason |

### When the journal cannot be read or written

- If `rule-runs.jsonl` cannot be read, the watcher starts no rule session and sends one
  notice, `Rule sessions are paused: <file> cannot be read (<reason>).` The rest of the watcher
  keeps running. When reading works again, and only when no other fault holds, one notice says
  `Rule sessions are running again: <file> can be read again.` While a write fault also holds, this read sends no notice: one `running again`
  notice comes only when both faults have ended, and it names the fault that ended last.
- If it cannot be written, the rows wait in memory, in order. While any row waits, no session
  starts, and one notice says `Rule sessions are paused: <file> cannot be written (<reason>).`
  When writing works again, the waiting rows are written in order and sessions start again.
  A failed write does not use up a try. The notice `Rule sessions are running again: <file> can
  be written again.` comes with the first write that succeeds after the pause: the waiting
  rows, or the copy or spawn row of a session start. Until such a write, no notice is sent, even
  when nothing waits. While a read fault also holds, this write sends no notice either: see above.
- If the watcher dies with rows still waiting, the last row that reached the file decides the
  run: `spawning` ends as `unknown`, `started` as in the table above.

### Runs

`omc event-rules runs` shows the last 20 entries, oldest first; `omc event-rules runs
<name>` shows the runs of one rule. Each run shows its start time, rule and title, its
outcome, the reply of the session, and the commands that open the session. On Linux and
macOS it is one line, `cd '<directory>' && claude --resume <session-id>`. On Windows it is
two lines, run in cmd or in PowerShell: `pushd "<directory>"`, then
`claude --resume <session-id>`. `pushd` also changes the drive, which `cd` does not in cmd.
A directory that contains $, a backtick, %, [, ], * or ? gets one line for each shell instead:
`cmd: pushd "<directory>" && claude --resume <session-id>` and
`PowerShell: Push-Location -LiteralPath '<directory>'; claude --resume <session-id>`. cmd still
expands %NAME% inside quotes, so a directory with a % can fail in cmd.

The outcome is `preparing the copy` while the copy is made, `running` while the session runs,
and then `ok`, `failed`, `stopped` or `unknown`, with the reason, followed by the cost in
dollars when claude reports one. A run that could not start shows `failed to start` with the
reason. The `expired` events, the messages `undelivered` after a failed write (shown as `message not
written to its session`), and the `gap` and `truncated` records of a rule are listed too;
`cancelled` runs are not. Each runs line has the subject, for example `2026-12-30 13:02  pr-rule  #12  unknown: may not have started; it is not run again`; a row written before the subject field shows its key instead. The replies of the 50 newest runs are kept in `event-watch/rule-runs/<run>.txt`. The `rule-runs.jsonl` file keeps every row younger than 48 hours; of the older rows it keeps the newest 400.

### What `test` reads

`test` needs `gh` installed and logged in, the same check as `omc event-watch --gh`.
It reads one page of 100 items per kind:

- `pr-merged`: the 100 most recently updated closed pull requests. The merged ones
  are shown.
- `issue-opened`: the 100 most recently created issues, open or closed. Pull requests
  are skipped.
- `ci-passed` and `ci-failed`: the 100 most recent workflow runs of the repository.
  From them, the 20 newest commit and branch groups whose runs have all completed.
  The combined check result of each group is read from GitHub. A group that GitHub
  still reports as pending is not shown, so fewer than 20 may appear.

CI covers only commits that have a GitHub Actions run in this repository. Runs from
forks are skipped, since they belong to another repository.

There is no time bound: an event is shown whatever its age, as long as it is on that
page. `enabledAt` is not used. `test` does not say when older events exist beyond the
page. The verdict does not depend on whether the rule is enabled.

Events are listed newest first. Times are in the local zone, to the minute. Each line
has `would run` or `skipped`, the time, the subject (`#<number> <title>` for pull
requests and issues, the title for CI), the author (`none` when unknown) and, for a
skipped event, the reason, for example `PR is #12, not #7`. The last line is
`N of M recent events match.` or `No recent event matches.`

### Rules file

- `rules.json` is in the `event-watch/` folder of the global OMC state directory
  (`$OMC_HOME/state` when `OMC_HOME` is set). It is written atomically under a lock,
  with mode 0600 where the platform supports it.
- A file that is not valid JSON, or has no `rules` list, makes every rules command fail
  and names the file. Nothing is written over it.
- An entry that fails validation is listed by name with the reason. `remove <name>`
  deletes it.

## Configuration

Settings live in the `eventWatch` section of `.omc-config.json`
(`$CLAUDE_CONFIG_DIR`, or `~/.claude`).

Notifications need `notifications.enabled` set to `true` in `.omc-config.json`
and a platform switch in the environment: `OMC_TELEGRAM=1`,
`OMC_DISCORD=1`, `OMC_SLACK=1`, `OMC_FEISHU=1` or `OMC_WEBHOOK=1`, plus that
platform's settings in `.omc-config.json`. `start` and the foreground run check
before they start: a `--git` path that is not a repository, `--gh` without a `gh`
login token, and no event-watch event that a platform can send each give one line on
stderr and exit code 1. So does `OMC_NOTIFY=0` (set by `omc --notify false`). Nothing
is detached. A platform can send an event only when its switch is set and its entry
in `notifications` is enabled, and `notifications.enabled` is `true`. The gh check
reads the login token locally, so an unreachable GitHub does not stop the start.

```json
{
  "eventWatch": {
    "tmux": { "keywords": ["deploy", "failed"] },
    "subscriptions": [
      {
        "name": "gate",
        "endpointEnv": "GATE_WS_URL",
        "filter": { "pointer": "/type", "value": "gate" },
        "projection": ["/id", "/title"],
        "adapter": ["/usr/bin/node", "/opt/hooks/gate-adapter.mjs"]
      }
    ]
  }
}
```

A subscription reads its endpoint from the environment variable named in
`endpointEnv`; the URL is not stored in the config. Each frame is parsed as JSON
and kept only when the value at `filter.pointer` equals `filter.value`. The
adapter gets the projection (the pointers in `projection`, as a JSON object) on
stdin and must print one JSON object `{"type": "...", "payload": {...}}` of at
most 8 KB on stdout. The adapter runs with an empty environment. A dropped
connection is retried with a growing delay of up to one minute.

Websocket subscriptions need a runtime with a global `WebSocket` (Node 22 and
later). Elsewhere the subscription shows `unsupported` in the log and the rest of
the watcher keeps running.

## Running as a service

```sh
omc service install event-watch -- --git /home/you/src/app --gh owner/app --gh-status
```

`omc service install event-watch` writes the user service (the systemd unit `omc-event-watch.service` on Linux, the launchd agent `com.oh-my-claudecode.event-watch` on macOS) and starts it. The unit does not carry `OMC_EVENT_WATCH`: install turns the switch on in settings.json, through the feature panel, and checks that it was saved. Words after `--` are the watcher options. Write each path in full: the unit runs without a shell, so `~` is not expanded. Repeat `--git` for each repository to watch.

`omc features disable event-watch` and `omc features reset event-watch` stop the service. Each one turns the switch off in settings.json; any value other than `1`, or no value, counts as off. Within about 30 seconds the running watcher exits, or, while a rule session runs, when that session ends. The service then checks settings.json every 30 seconds and starts no watcher while the switch is off. `omc features enable event-watch` starts it again, without an install.

`omc service status` shows whether the service runs. `omc service uninstall event-watch` stops it and removes the unit. Restart rules and logs: see [Services](REFERENCE.md#services-omc-service).

`enable` checks only whether a watcher is running. While the service runs, `enable`
starts no second process. It cannot see whether the unit is installed. If the service
is stopped when you enable a rule, `enable` starts a rules-only watcher; starting the
service then replaces it with the full watcher. If a rule session is running at that
moment, the service refuses to replace the watcher and exits with code 76; its message
says so, and the service waits 30 seconds and tries again without counting a failure.

The service does not start in a repository. Pass `--git` with each repository to watch:
without it the watcher uses its working directory, and `start` refuses a directory that
is not a git repository.

## Daemon log

The detached daemon writes its stdout and stderr to `event-watch.log` in the
`event-watch/` folder of the global OMC state directory. `start` and `status`
print that path. While the daemon runs, `status` also lists the state of each websocket
subscription: `connecting`, `open`, `closed`, `unsupported` or `missing-endpoint`.
A fatal poll error (for example gh logged out) ends the daemon
with exit code 1, and its reason is written to the same log.

## Updates while running

With `OMC_DAEMON_HANDOFF=1`, the detached daemon started by `omc event-watch start`
moves to the installed OMC version after an update. It checks for newer code at most
every 30 seconds. While a rule session runs, or while `rule-runs.jsonl` cannot be read, the
update waits for the next check; an unreadable file is logged with its reason. When the installed
code loads, the daemon closes its websocket subscriptions, saves the GitHub state and the GitHub
Actions status, and starts the newer code as a successor with the same arguments. If the successor
is still running after five seconds, the old daemon exits with code 0 and `status` shows the
successor's pid. If the successor exits with an error, the old daemon keeps watching
with its own code and the state of its collectors, reopens its subscriptions, and does
not try the newer code again for ten minutes.

A stop (`omc event-watch stop`) during a handoff ends the daemon. It also ends a
successor that is already running, and the old daemon does not resume, even when the
successor exits with an error.

Under a service (`OMC_SERVICE=1` with the service launcher) the daemon saves the
GitHub state and the GitHub Actions status and exits with code 75, so the service
manager starts it again with the newer code or the changed settings. A detached daemon does not inherit the `OMC_SERVICE`,
`OMC_SERVICE_NAME` and `OMC_SERVICE_LAUNCHER` variables, so a daemon started from a
service process runs as a daemon.

A foreground run (`--foreground` in a terminal) does not move; restart it yourself.

What a handoff does not carry over:

- Quiet-pane counts for `tmux-stale` start again. A pane whose `tmux-stale` event was
  already sent is reported again `--stale-min` minutes after the handoff, so an idle
  pane can notify you once more after each update.
- A tmux line that changed during the handoff is part of the new baseline, so
  `tmux-keyword` does not report it.
- A websocket frame that arrives while the observers are closed is lost. Each
  subscription opens again in the successor.
- The GitHub pull request and workflow run state is carried over only when the
  successor starts within ten minutes and the saved state is for the same repository.
  Otherwise the successor's first poll is a baseline, as on any start.
- The GitHub Actions status is carried over under the same ten-minute limit. A change
  made during the handoff is reported once, by the successor.

## Limits

- The watcher reads the local state of the repositories it is given; it does not
  fetch them.
- tmux sampling covers every pane of the tmux server that the `tmux` binary can
  reach.
- Deploy drift compares the plugin registered under `oh-my-claudecode@omc` in
  `installed_plugins.json` (in `$CLAUDE_CONFIG_DIR/plugins`) with the checkout:
  versions first, then the registry's `gitCommitSha` against the checkout HEAD.
  An entry without `gitCommitSha`, or a checkout that is not a git repository,
  gives `unknown` when the versions are equal, and nothing is sent.
