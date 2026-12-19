#!/usr/bin/env bash
# Probe: does the model pick a routing skill for a security review request?
# Needs a logged-in Claude Code session, so the owner runs it by hand.
# Usage: native-first-probe.sh <test-repo>
#   <test-repo> is a git checkout with an `origin` remote and the plugin
#   installed from this branch. Opens when 2 or more of 3 runs call the
#   native-first or security-review skill; closes at 0 of 3.
set -euo pipefail

REPO="${1:?usage: native-first-probe.sh <test-repo>}"
RUNS=3
PROMPT="zrób przegląd bezpieczeństwa moich zmian"
hits=0

for run in $(seq 1 "$RUNS"); do
  output=$(cd "$REPO" && claude -p "$PROMPT" --output-format stream-json --verbose)
  if printf '%s\n' "$output" | grep -E -q '"skill": ?"(native-first|security-review)"'; then
    hits=$((hits + 1))
  fi
  echo "run $run: routing skill called=$hits/$run so far"
done

echo "native-first or security-review called in $hits of $RUNS runs"
if [ "$hits" -ge 2 ]; then
  echo "verdict: opens (keep the skill model-invocable)"
elif [ "$hits" -eq 0 ]; then
  echo "verdict: closes (add when_to_use triggers, rerun; then disable-model-invocation)"
else
  echo "verdict: inconclusive (rerun)"
fi
