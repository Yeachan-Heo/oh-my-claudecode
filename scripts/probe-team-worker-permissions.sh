#!/usr/bin/env bash
# Host probe for OMC_TEAM_WORKER_PERMISSIONS=guarded (team worker permission profiles).
#
# The probe needs a logged-in Claude Code and Codex session and a running tmux server, so it runs on the
# owner's host. It is not part of CI and must not run with a HOME that has no login. It starts one worker per
# provider in a fresh throwaway git repository and writes the captured tmux panes, the CLI versions and the
# outcome to a new output directory, which it prints.
#
# Checks it records (the step's acceptance text decides the outcome):
#   claude: the pane reaches an empty prompt with the auto mode footer, the task reaches completed, no consent
#           question waits. Anything else (Manual start, a question to switch to auto, a rejected --settings
#           value) means the guarded Claude profile must keep its acceptEdits fallback.
#   codex:  omc team api claim-task writes without a pending consent question. A waiting question means the
#           guarded Codex profile must keep -s workspace-write -a never.
#   bridge: with omc removed from PATH the worker calls the plugin bridge. Run it by hand with the bridge
#           command from src/utils/omc-cli-rendering.ts and record whether the read profile is refused.
set -euo pipefail

out="$(mktemp -d)"
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT

echo "output: $out"
claude --version > "$out/claude-version.txt" 2>&1 || echo "claude --version failed" >> "$out/claude-version.txt"
codex --version > "$out/codex-version.txt" 2>&1 || echo "codex --version failed" >> "$out/codex-version.txt"

git -C "$repo" init -q
git -C "$repo" -c user.name=probe -c user.email=probe@example.invalid commit -q --allow-empty -m init

capture_panes() {
  local label="$1"
  tmux list-panes -a -F '#{pane_id}' 2>/dev/null | while read -r pane; do
    echo "== $label pane $pane"
    tmux capture-pane -p -S -80 -t "$pane"
  done > "$out/panes-$label.txt" || true
}

(
  cd "$repo"
  OMC_TEAM_WORKER_PERMISSIONS=guarded timeout 900 omc team 1:claude:executor "create the file probe.txt with the text ok" \
    > "$out/team-claude.log" 2>&1 || echo "omc team (claude) exited $?" >> "$out/team-claude.log"
)
capture_panes claude
cp "$repo/probe.txt" "$out/probe-claude.txt" 2>/dev/null || echo "no probe.txt written by claude" > "$out/probe-claude.txt"

(
  cd "$repo"
  OMC_TEAM_WORKER_PERMISSIONS=guarded timeout 900 omc team 1:codex:executor "create the file probe-codex.txt with the text ok" \
    > "$out/team-codex.log" 2>&1 || echo "omc team (codex) exited $?" >> "$out/team-codex.log"
)
capture_panes codex

echo "done: read $out/panes-claude.txt and $out/panes-codex.txt, then record the verdict for each check above"
