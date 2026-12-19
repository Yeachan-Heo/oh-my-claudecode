#!/usr/bin/env bash
# Probe of the context window that a Claude Code session reads for two model levels behind one provider.
# Owner-run only: it needs a provider profile that reaches a real endpoint with a provider key.
#   OMC_PROVIDER_PROFILE=<profile> OMC_PROVIDER_PROFILES_FILE=<file> scripts/provider/probe-model-window.sh
# OMC_PROVIDER_PROFILES_FILE must be set: the temporary HOME hides the default profile path.
# The profile must map the levels to the model ids m-small and m-big. The script runs in a temporary HOME,
# never in the real ~/.claude or ~/.omc, and prints the /autocompact report of each level.
# With the switch on the default level gets CLAUDE_CODE_MAX_CONTEXT_TOKENS; this probe sets only that
# variable and a modelSettings window for m-big, then reports what the host shows.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
launch="${PROVIDER_LAUNCH:-node $here/provider-launch.cjs}"
sandbox="$(mktemp -d)"
trap 'rm -rf "$sandbox"' EXIT

export HOME="$sandbox/home"
mkdir -p "$HOME"
settings="$sandbox/settings.json"
cat > "$settings" <<'JSON'
{
  "modelSettings": { "m-big": { "autoCompactWindow": 150000 } }
}
JSON

export CLAUDE_CODE_MAX_CONTEXT_TOKENS=128000
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW

for level in m-small m-big; do
  echo "== level $level"
  # shellcheck disable=SC2086
  $launch --settings "$settings" -p --model "$level" "/autocompact" || echo "level $level: exit $?"
done
