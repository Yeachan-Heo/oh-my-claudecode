#!/usr/bin/env bash
# Probe S4: when does the host clear stop_hook_active? The owner runs this with a logged-in Claude Code session.
# The probe needs an account, so it is not run by the test suite. HOME is a fresh directory; no account file is copied.
#
# Usage: scripts/probes/s4-stop-hook-flag.sh <empty work dir>
# Reads: the Stop inputs written to <work dir>/stop-inputs.jsonl, one JSON object per Stop.
# Opening result: the second Stop of the same turn (after a tool call) has stop_hook_active false.
# Closing result: stop_hook_active stays true until the turn ends.
set -euo pipefail

work="${1:?usage: s4-stop-hook-flag.sh <empty work dir>}"
mkdir -p "$work/home" "$work/project"
log="$work/stop-inputs.jsonl"
flag="$work/blocked-once"
: > "$log"
rm -f "$flag"

cat > "$work/stop-hook.mjs" <<'EOF'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(process.env.S4_LOG, `${JSON.stringify(input)}\n`);
// Block once, so the turn continues with a tool call and a second Stop.
if (!existsSync(process.env.S4_FLAG)) {
  writeFileSync(process.env.S4_FLAG, '1');
  console.log(JSON.stringify({ decision: 'block', reason: 'run `ls` and stop' }));
}
EOF

cat > "$work/settings.json" <<EOF
{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node $work/stop-hook.mjs"}]}]}}
EOF

(
  cd "$work/project"
  S4_LOG="$log" S4_FLAG="$flag" HOME="$work/home" \
    claude -p "Say hello." --settings "$work/settings.json" >/dev/null
)

node -e '
const fs = require("fs");
const lines = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
console.log(`stops: ${lines.length}`);
lines.forEach((l, i) => console.log(`stop ${i + 1}: stop_hook_active=${l.stop_hook_active}`));
' "$log"
