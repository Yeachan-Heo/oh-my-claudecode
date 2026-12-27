#!/usr/bin/env bash
# Probe of the context window that a Claude Code session reads for two model levels behind one provider.
# Owner-run only: it needs a provider profile that reaches a real endpoint with a provider key.
#   OMC_PROVIDER_PROFILE=<profile> OMC_PROVIDER_PROFILES_FILE=<file> scripts/provider/probe-model-window.sh
# OMC_PROVIDER_PROFILES_FILE must be set: the temporary HOME hides the default profile path.
# Key file paths in the profile must be absolute: the temporary HOME hides the real home, so a `~/` path fails with exit 3.
# The profile must map the levels to the model ids m-small and m-big. The script runs in a temporary HOME,
# never in the real ~/.claude or ~/.omc, and prints the /autocompact report of each level.
# The catalog switch (OMC_PROVIDER_MODEL_CATALOG) is unset for the probe: with it on, the launcher sets
# CLAUDE_CODE_MAX_CONTEXT_TOKENS itself and replaces the value below. With it off, the env block of the
# settings file reaches the session unchanged, so the probe sets CLAUDE_CODE_MAX_CONTEXT_TOKENS there,
# and a modelSettings window for m-big.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${PROVIDER_LAUNCH:-}" ]; then read -r -a launch <<<"$PROVIDER_LAUNCH"; else launch=(node "$here/provider-launch.cjs"); fi
sandbox="$(mktemp -d)"
trap 'rm -rf "$sandbox"' EXIT

export HOME="$sandbox/home"
mkdir -p "$HOME"
settings="$sandbox/settings.json"
cat > "$settings" <<'JSON'
{
  "env": { "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "128000" },
  "modelSettings": { "m-big": { "autoCompactWindow": 150000 } }
}
JSON

unset OMC_PROVIDER_MODEL_CATALOG
# The launcher hands the config dir and the state dirs to the session: none of them is taken from the owner's environment, so the sessions read
# and write the sandbox only.
unset CLAUDE_CONFIG_DIR OMC_PROVIDER_STATE_DIR OMC_PROVIDER_PROXY_DIR OMC_STATE_DIR

failed=0
for level in m-small m-big; do
  echo "== level $level"
  "${launch[@]}" --settings "$settings" -p --model "$level" "/autocompact" || { echo "level $level: exit $?"; failed=1; }
done
exit "$failed"
