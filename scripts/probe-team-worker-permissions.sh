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

shutdown_team() {
  local team="$1"
  [ -n "$team" ] && omc team shutdown "$team" --force >> "$out/shutdown.log" 2>&1 || true
}
cleanup() {
  shutdown_team "$team_claude"
  shutdown_team "$team_codex"
  rm -rf "$repo"
}
trap cleanup EXIT

echo "output: $out"
claude --version > "$out/claude-version.txt" 2>&1 || echo "claude --version failed" >> "$out/claude-version.txt"
codex --version > "$out/codex-version.txt" 2>&1 || echo "codex --version failed" >> "$out/codex-version.txt"

git -C "$repo" init -q
git -C "$repo" -c user.name=probe -c user.email=probe@example.invalid commit -q --allow-empty -m init

# Waits until the team leaves its running phase, or the time limit passes. Only the status lines are kept.
wait_team() {
  local team="$1" label="$2" waited=0
  while [ "$waited" -lt 900 ]; do
    omc team status "$team" > "$out/status-$label.txt" 2>&1 || true
    if grep -Eq 'phase=(completed|failed|cancelled)' "$out/status-$label.txt"; then return 0; fi
    sleep 15
    waited=$((waited + 15))
  done
  echo "time limit reached before the team finished" >> "$out/status-$label.txt"
}

# Captures the panes of the team session that the team start named, not every pane on the host.
capture_team_panes() {
  local label="$1" team="$2"
  tmux list-panes -a -F '#{session_name} #{pane_id}' 2>/dev/null | while read -r session pane; do
    case "$session" in *"$team"*) ;; *) continue ;; esac
    echo "== $label pane $pane"
    tmux capture-pane -p -S -80 -t "$pane"
  done > "$out/panes-$label.txt" || true
}

(
  cd "$repo"
  OMC_TEAM_WORKER_PERMISSIONS=guarded timeout 900 omc team 1:claude:executor "create the file probe.txt with the text ok" \
    > "$out/team-claude.log" 2>&1 || echo "omc team (claude) exited $?" >> "$out/team-claude.log"
)
team_claude="$(sed -n 's/^Team started: //p' "$out/team-claude.log" | head -n 1)"
[ -n "$team_claude" ] && wait_team "$team_claude" claude
capture_team_panes claude "$team_claude"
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
team_codex="$(sed -n 's/^Team started: //p' "$out/team-codex.log" | head -n 1)"
[ -n "$team_codex" ] && wait_team "$team_codex" codex
capture_team_panes codex "$team_codex"

echo "done: read $out/panes-claude.txt, $out/panes-auto.txt and $out/panes-codex.txt, then record the verdict for each check above"
