#!/bin/sh
# Probe for the hard run budget in headless ralph sessions (omc ralph afk).
#
# Question: does a plugin hook fire in a session started with
# `--setting-sources project,local`, and does a hook passed with `--settings` fire?
# The answer decides whether `omc ralph afk` may run with OMC_BUDGET_ENFORCE=hard
# without OMC_AFK_INCLUDE_USER_SETTINGS=1.
#
# Needs a logged-in Claude Code and the plugin installed: run it by hand, never in CI.
#
# Usage: sh scripts/budget-hooks-probe.sh <plugin-root> <test-repo>
# The test repo must be a scratch git repository; the script writes only under <test-repo>/.omc.
set -eu

PLUGIN_ROOT=${1:?usage: budget-hooks-probe.sh <plugin-root> <test-repo>}
REPO=${2:?usage: budget-hooks-probe.sh <plugin-root> <test-repo>}
SHADOW="$REPO/.omc/state/enforcement/shadow.jsonl"

mkdir -p "$REPO/.omc/state"
printf '{"active":true}\n' > "$REPO/.omc/state/ralph-state.json"
export OMC_BUDGET_ENFORCE=shadow
export OMC_RUN_BUDGET_TOKENS=1
cd "$REPO"

check() {
  if [ -f "$SHADOW" ] && grep -q '"rule":"budget-stop"' "$SHADOW"; then
    echo "$1: row written (plugin hook ran)"
  else
    echo "$1: no row (plugin hook did not run)"
  fi
  rm -f "$SHADOW"
}

rm -f "$SHADOW"
claude -p "reply OK" --setting-sources project,local >/dev/null 2>&1 || true
check "(1) --setting-sources project,local"

HOOKS=$(printf '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node %s/scripts/run.cjs %s/scripts/budget-guard.mjs"}]}]}}' "$PLUGIN_ROOT" "$PLUGIN_ROOT")
claude -p "reply OK" --setting-sources project,local --settings "$HOOKS" >/dev/null 2>&1 || true
check "(2) --settings hook"
