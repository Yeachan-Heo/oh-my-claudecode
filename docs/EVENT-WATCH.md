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
| `--deploy-drift <checkout>` | off | compare a checkout with the cached plugin every five minutes |
| `--foreground` | off | with `start`, run in the foreground instead of detaching |

## Events

| Event | Source | Fires when |
| --- | --- | --- |
| `git-commit` | git | HEAD moves; the detail is the short sha and the subject (first 120 characters) |
| `git-branch` | git | the checked-out branch changes |
| `tmux-stale` | tmux | a pane's tail is unchanged for `--stale-min` minutes (once per stable period) |
| `tmux-keyword` | tmux | a new last line contains a word from `eventWatch.tmux.keywords` |
| `github-pr` | gh or webhook | a pull request changes state (`OPEN`, `CLOSED`, `MERGED`) |
| `github-run` | gh or webhook | a workflow run changes state or completes |
| `github-status` | status page | the status of the `GitHub Actions` component changes |
| `ws-event` | websocket | a subscription frame passes its filter and the adapter returns an event |
| `deploy-drift` | checkout and plugin cache | the cached plugin and the checkout differ |

The first observation of a repository or tmux pane only sets its baseline;
nothing is sent for it. The first successful read of a repository's pull
request list sets the pull request baseline, and a pull request number first
seen after that is sent as `github-pr`. Git state is kept between restarts, so
a restart without new commits sends nothing.

Each event has a stable id (for example `gh:owner/repo:pr:7:MERGED`). An id is
sent once: the polling observer and the webhook listener share the same id
register, so a change seen by both is notified once. Token-shaped values in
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
are reported, and the answer to GitHub does not wait for the notification.

## Configuration

Settings live in the `eventWatch` section of `.omc-config.json`
(`$CLAUDE_CONFIG_DIR`, or `~/.claude`).

Notifications need a platform switch in the environment: `OMC_TELEGRAM=1`,
`OMC_DISCORD=1`, `OMC_SLACK=1`, `OMC_FEISHU=1` or `OMC_WEBHOOK=1`, plus that
platform's settings in `.omc-config.json`. `start` and the foreground run check
before they start: a `--git` path that is not a repository, `--gh` without a
`gh` login, and a missing platform switch each give one line on stderr and exit
code 1. Nothing is detached.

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
ExecStart=omc event-watch start --foreground --gh owner/app --gh-status
Restart=on-failure

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now omc-event-watch`.

## Daemon log

The detached daemon writes its stdout and stderr to `event-watch.log` in the
`event-watch/` folder of the global OMC state directory. `start` and `status`
print that path. A fatal poll error (for example gh logged out) ends the daemon
with exit code 1, and its reason is written to the same log.

## Limits

- The watcher reads the local state of the repositories it is given; it does not
  fetch them.
- tmux sampling covers every pane of the tmux server that the `tmux` binary can
  reach.
- Deploy drift compares versions. It compares commits only when the cached
  plugin directory is a git repository; otherwise the result is `unknown` and
  nothing is sent.
