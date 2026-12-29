#!/usr/bin/env bash
# Host probe for OMC_TEAM_WORKER_PERMISSIONS=guarded (team worker permission profiles).
#
# The probe needs a logged-in Claude Code and Codex session and a running tmux server, so it runs on the
# owner's host. It is not part of CI and must not run with a HOME that has no login. It starts one worker per
# provider in a fresh throwaway git repository, waits for the team to finish or for a time limit, records the
# outcome to a new output directory, shuts the team down, and only then removes the repository.
#
# Checks it records (the step's acceptance text decides the outcome):
#   claude (profile): the guarded team worker creates probe.txt and the team reaches a finished phase.
#   claude (auto):    a plain `claude --permission-mode auto` session with the guarded settings shows an empty prompt
#                     with the auto mode footer and no consent question. Anything else means the guarded Claude
#                     profile must keep its acceptEdits fallback.
#   codex:            omc team api claim-task writes without a pending consent question. A waiting question means the
#                     guarded Codex profile must keep -s workspace-write -a never.
#   bridge:           with omc removed from PATH the worker calls the plugin bridge. Run it by hand with the bridge
#                     command from src/utils/omc-cli-rendering.ts and record whether the read profile is refused.
set -euo pipefail

out="$(mktemp -d)"
repo="$(mktemp -d)"
team_claude=""
team_codex=""
session_claude=""
session_codex=""
keep_repo=0

# A team start prints "Team started: <name>", or "Team start incomplete: <name>" when it fails, and then the line
# "tmux session: <session>". Both are read from the log, so a failed start is shut down and its panes are captured.
team_of() { sed -nE 's/^Team (started|start incomplete): //p' "$1" | head -n 1; }
session_of() { sed -n 's/^tmux session: //p' "$1" | head -n 1; }

# A team start that names no team cannot be shut down by name, so the script stops here and keeps the repository.
require_team_name() {
  local team="$1" label="$2" log="$3"
  if [ -n "$team" ]; then return 0; fi
  echo "$label: no team name in $log; stopped, repository kept at $repo" | tee -a "$out/shutdown.log" >&2
  keep_repo=1
  exit 1
}

# Runs omc in the repository, where the team state lives. A team counts as closed only when its shutdown succeeds.
shutdown_team() {
  local team="$1"
  [ -n "$team" ] || return 0
  if (cd "$repo" && omc team shutdown "$team" --force) >> "$out/shutdown.log" 2>&1; then
    return 0
  fi
  echo "shutdown of team $team not confirmed" >> "$out/shutdown.log"
  keep_repo=1
}
cleanup() {
  shutdown_team "$team_claude"
  shutdown_team "$team_codex"
  if [ "$keep_repo" -eq 1 ]; then
    echo "repository kept at $repo: a team was not confirmed shut down" >> "$out/shutdown.log"
  else
    rm -rf "$repo"
  fi
}
trap cleanup EXIT

echo "output: $out"
claude --version > "$out/claude-version.txt" 2>&1 || echo "claude --version failed" >> "$out/claude-version.txt"
codex --version > "$out/codex-version.txt" 2>&1 || echo "codex --version failed" >> "$out/codex-version.txt"

git -C "$repo" init -q
git -C "$repo" -c user.name=probe -c user.email=probe@example.invalid commit -q --allow-empty -m init

# Waits until the team leaves its running phase, or the time limit passes. Only the status lines are kept.
# The status is read in the repository, where the team state lives.
wait_team() {
  local team="$1" label="$2" waited=0
  while [ "$waited" -lt 900 ]; do
    (cd "$repo" && omc team status "$team") > "$out/status-$label.txt" 2>&1 || true
    if grep -Eq 'phase=(completed|failed|cancelled)' "$out/status-$label.txt"; then return 0; fi
    sleep 15
    waited=$((waited + 15))
  done
  echo "time limit reached before the team finished" >> "$out/status-$label.txt"
}

# Captures the panes of the tmux session that the team start named. An empty name captures nothing.
capture_team_panes() {
  local label="$1" session="$2"
  [ -n "$session" ] || return 0
  tmux list-panes -a -F '#{session_name}:#{window_index} #{pane_id}' 2>/dev/null | while read -r name pane; do
    [ "$name" = "$session" ] || continue
    echo "== $label pane $pane"
    tmux capture-pane -p -S -80 -t "$pane"
  done > "$out/panes-$label.txt" || true
}

(
  cd "$repo"
  OMC_TEAM_WORKER_PERMISSIONS=guarded timeout 900 omc team 1:claude:executor "create the file probe.txt with the text ok" \
    > "$out/team-claude.log" 2>&1 || echo "omc team (claude) exited $?" >> "$out/team-claude.log"
)
team_claude="$(team_of "$out/team-claude.log")"
require_team_name "$team_claude" claude "$out/team-claude.log"
session_claude="$(session_of "$out/team-claude.log")"
wait_team "$team_claude" claude
capture_team_panes claude "$session_claude"
cp "$repo/probe.txt" "$out/probe-claude.txt" 2>/dev/null || echo "no probe.txt written by claude" > "$out/probe-claude.txt"

# Auto mode probe: a plain session, not a team worker, so the guarded flags of the team do not force acceptEdits.
tmux new-session -d -s "probe-auto-$$" -c "$repo" \
  "claude --permission-mode auto --settings '{\"permissions\":{\"denyInsteadOfPrompting\":true}}' --allowedTools 'Bash(omc team api:*)' --add-dir '$repo'"
sleep 60
tmux capture-pane -p -S -80 -t "probe-auto-$$" > "$out/panes-auto.txt" || true
tmux kill-session -t "probe-auto-$$" 2>/dev/null || true

(
  cd "$repo"
  OMC_TEAM_WORKER_PERMISSIONS=guarded timeout 900 omc team 1:codex:executor "create the file probe-codex.txt with the text ok" \
    > "$out/team-codex.log" 2>&1 || echo "omc team (codex) exited $?" >> "$out/team-codex.log"
)
team_codex="$(team_of "$out/team-codex.log")"
require_team_name "$team_codex" codex "$out/team-codex.log"
session_codex="$(session_of "$out/team-codex.log")"
wait_team "$team_codex" codex
capture_team_panes codex "$session_codex"

echo "done: read $out/panes-claude.txt, $out/panes-auto.txt and $out/panes-codex.txt, then record the verdict for each check above"
