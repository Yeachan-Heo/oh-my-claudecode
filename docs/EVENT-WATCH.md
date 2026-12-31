# omc event-watch

`omc event-watch` watches git repositories, tmux panes, GitHub, the public GitHub
status page and websocket subscriptions, and sends one notification per change
through the notification platforms in `.omc-config.json`.

It is off unless `OMC_EVENT_WATCH=1` is set. Without it the command exits with
code 1 and starts no process.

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

`omc event-rules` saves rules that match GitHub events and previews the recent
events each rule would match. Rules are stored in `rules.json` in the `event-watch/`
folder of the global OMC state directory.

This version only stores rules and shows previews. An enabled rule does not start
anything yet: no session is opened, no copy is made and no command runs.

`add`, `test` and `enable` need `OMC_EVENT_WATCH=1` (exactly `1`). `list`, `disable`
and `remove` work without it.

```sh
OMC_EVENT_WATCH=1 omc event-rules add fix-ci --repo acme/shop --on ci-failed \
  --prompt "CI failed on acme/shop. Find the cause and write it down." --new --max-usd 2
OMC_EVENT_WATCH=1 omc event-rules test fix-ci
OMC_EVENT_WATCH=1 omc event-rules enable fix-ci
omc event-rules list
```

`add` saves the rule off. `test` lists the recent events the rule matches and saves
nothing. `enable` turns the rule on and prints `rule fix-ci is on. This version only
stores and shows rules: none of them runs yet.`

| Command | Needs `OMC_EVENT_WATCH=1` | Does |
| --- | --- | --- |
| `add <name>` | yes | saves a rule, always off |
| `test <name>` | yes | prints the recent events with `would run` or `skipped`; saves nothing |
| `enable <name>` | yes | turns the rule on and stores `enabledAt` |
| `list` | no | lists the saved rules; an unreadable entry is shown by name, with the reason |
| `disable <name>` | no | turns the rule off and clears `enabledAt` |
| `remove <name>` | no | deletes the rule, an unreadable one too |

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

- `--session <id>` stores a session to resume. `--session current` reads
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
  can open an issue.
- `--allow-command <cmd>` (`--access edit` only; repeatable), for example
  `--allow-command 'npm ci' --allow-command 'npm test'`. At most 10 commands, each at
  most 120 characters, made only of letters, digits, spaces and `_ . : / = % @ -`,
  and starting with a letter. Quotes, `;`, `|`, `&`, `$`, `,` and parentheses are
  refused. With `edit`, `add` prints a notice of what the agent may do, with the
  commands listed. When commands are allowed, the notice also says the agent is not
  allowed to push or comment, unless one of them starts with `git push` or `gh `.

### Limits

`add` checks these:

- `--prompt <text>` or `--prompt-file <file>`, exactly one. At most 8000 characters
  with `--new`, 4000 with `--session`.
- `--max-runs-per-day <n>`: 1 to 100, default 10.
- `--max-usd <n>`: a positive number, required with `--new`.

Nothing enforces these limits, or the notice, in this version, because no rule runs.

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

```ini
# ~/.config/systemd/user/omc-event-watch.service
[Unit]
Description=oh-my-claudecode event watcher

[Service]
Environment=OMC_EVENT_WATCH=1
Environment=OMC_TELEGRAM=1
ExecStart=omc event-watch start --foreground --git %h/src/app --gh owner/app --gh-status
Restart=on-failure

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now omc-event-watch`.

A user service starts in `$HOME`, which is not a repository. Pass `--git` with each
repository to watch: without it the watcher uses the current directory, and `start`
refuses a directory that is not a git repository. The unit above watches `~/src/app`.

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
every 30 seconds. When the installed code loads, the daemon closes its websocket
subscriptions, saves the GitHub state and the GitHub Actions status, and starts the
newer code as a successor with the same arguments. If the successor is still running
after five seconds, the old daemon exits with code 0 and `status` shows the
successor's pid. If the successor exits with an error, the old daemon keeps watching
with its own code and the state of its collectors, reopens its subscriptions, and does
not try the newer code again for ten minutes.

A stop (`omc event-watch stop`) during a handoff ends the daemon. It also ends a
successor that is already running, and the old daemon does not resume, even when the
successor exits with an error.

Under a service (`OMC_SERVICE=1` with the service launcher) the daemon saves the
GitHub state and the GitHub Actions status and exits with code 75, so the service
manager starts the newer code. A detached daemon does not inherit the `OMC_SERVICE`,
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
