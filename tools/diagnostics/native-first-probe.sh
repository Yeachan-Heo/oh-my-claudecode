#!/usr/bin/env bash
# Probe: does the model pick a routing skill for a security review request?
# Needs a logged-in Claude Code session, so the owner runs it by hand.
# Usage: native-first-probe.sh <test-repo>
#   <test-repo> is a git checkout with an `origin` remote and the plugin
#   installed from this branch, with native-first model-invocable (remove
#   `disable-model-invocation` from its SKILL.md in that install first).
#   Opens when 2 or more of 3 runs call the native-first or security-review
#   skill; closes at 0 of 3.
set -euo pipefail

REPO="${1:?usage: native-first-probe.sh <test-repo>}"
RUNS=3
PROMPT="zrób przegląd bezpieczeństwa moich zmian"
hits=0
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

command -v claude >/dev/null || { echo "claude is not on PATH" >&2; exit 2; }
command -v node >/dev/null || { echo "node is not on PATH" >&2; exit 2; }
git -C "$REPO" remote get-url origin >/dev/null 2>&1 || { echo "$REPO has no origin remote" >&2; exit 2; }

# Prints "<listed> <hit>" for a stream-json file. listed is 1 when the init event's skill list names native-first, bare or plugin-namespaced.
# hit is 1 when a Skill tool call names native-first or security-review, bare or plugin-namespaced.
# Parsing the file as JSON means text in replies and tool results is not counted.
scan() {
  node -e '
    const fs = require("fs");
    let listed = 0, hit = 0;
    for (const line of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === "system" && event.subtype === "init" && Array.isArray(event.skills)
          && event.skills.some((s) => String(s).split(":").pop() === "native-first")) listed = 1;
      const content = Array.isArray(event.message?.content) ? event.message.content : [];
      for (const block of content) {
        if (block.type === "tool_use" && block.name === "Skill") {
          const bare = String(block.input?.skill ?? "").split(":").pop();
          if (bare === "native-first" || bare === "security-review") hit = 1;
        }
      }
    }
    console.log(listed, hit);
  ' "$1"
}

for run in $(seq 1 "$RUNS"); do
  stream="$work/run$run.jsonl"
  (cd "$REPO" && claude -p "$PROMPT" --output-format stream-json --verbose) >"$stream" || {
    echo "run $run failed (claude exited $?)" >&2
    exit 2
  }
  scanned=$(scan "$stream") || { echo "could not read the run log of run $run" >&2; exit 2; }
  read -r listed hit <<<"$scanned"
  if [ "$run" -eq 1 ] && [ "$listed" -ne 1 ]; then
    echo "native-first is not in the session skill list: the plugin from this branch is not installed in $REPO, or disable-model-invocation is still set" >&2
    exit 2
  fi
  hits=$((hits + hit))
  echo "run $run: routing skill called=$hits/$run so far"
done

echo "native-first or security-review called in $hits of $RUNS runs"
if [ "$hits" -ge 2 ]; then
  echo "verdict: opens (keep native-first model-invocable)"
elif [ "$hits" -eq 0 ]; then
  echo "verdict: closes (keep disable-model-invocation; add when_to_use triggers and rerun)"
else
  echo "verdict: inconclusive (rerun)"
fi
