#!/usr/bin/env bash
# Owner probe: can a Claude Code main session run on a Kiro model through the gateway, and does its tool call come back?
#
# Needs a Kiro API key (ksk_...) in KIRO_API_KEY, its region in KIRO_API_REGION, and the claude CLI on PATH. The key is
# read from the environment only: it is written to a 0600 profile file in a temporary HOME and never printed.
# The main session is opened with OMC_PROVIDER_TRANSLATED_MAIN=1, the probe switch of provider-launch.cjs.
#
# Opening result: the session answers and calls Read once (proxy.log shows one POST /v1/messages per model turn).
# Closing result: the session errors or the tool result never arrives. Then keep Kiro for provider-task and workers only.
#
#   KIRO_API_KEY=ksk_... KIRO_API_REGION=us-east-1 bash scripts/provider/probe-kiro-session.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${KIRO_API_KEY:?set KIRO_API_KEY to the ksk_ key}"
: "${KIRO_API_REGION:?set KIRO_API_REGION, for example us-east-1}"
case "$KIRO_API_KEY" in ksk_*) ;; *) echo "probe: KIRO_API_KEY must start with ksk_" >&2; exit 2 ;; esac
command -v claude >/dev/null || { echo "probe: claude is not on PATH" >&2; exit 2; }

sandbox="$(mktemp -d "${TMPDIR:-/tmp}/omc-probe-kiro-XXXXXX")"
proxy_up=0
cleanup() {
  # The gateway is a detached daemon that holds the key: it stops before the sandbox and its state go.
  if [ "$proxy_up" = 1 ]; then
    node "$here/provider-proxy.mjs" stop --profile kiro >/dev/null 2>&1 || true
  fi
  rm -rf "$sandbox"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
chmod 700 "$sandbox"
export HOME="$sandbox/home"
mkdir -p "$HOME/project"
profiles="$sandbox/providers.json"
settings="$sandbox/settings.json"
state="$sandbox/state"

node -e '
  const fs = require("node:fs");
  const [file, region] = process.argv.slice(1);
  const model = { id: "auto", wireApi: "kiro" };
  const profile = {
    baseUrl: `https://runtime.${region}.kiro.dev/`,
    apiKey: { env: "KIRO_API_KEY" },
    models: { opus: model, sonnet: model, haiku: model, default: "sonnet" },
  };
  fs.writeFileSync(file, JSON.stringify({ defaultProfile: "kiro", profiles: { kiro: profile } }, null, 2) + "\n", { mode: 0o600 });
' "$profiles" "$KIRO_API_REGION"
printf '{"env":{}}\n' > "$settings"
printf '# Probe\nOMC kiro probe line one.\n' > "$HOME/project/README.md"

cd "$HOME/project"
export OMC_KIRO=1 OMC_PROVIDER_PROFILES_FILE="$profiles" OMC_PROVIDER_PROFILE=kiro OMC_PROVIDER_STATE_DIR="$state"
# The gateway runs before the session: provider-launch sends the session to the gateway only while it is up.
node "$here/provider-proxy.mjs" start --profile kiro --port 0 || { echo "probe: the gateway did not start" >&2; exit 1; }
proxy_up=1
set +e
OMC_PROVIDER_TRANSLATED_MAIN=1 \
node "$here/provider-launch.cjs" --settings "$settings" -p "Read README.md and reply with its first line"
launch_exit=$?
set -e

echo "probe: provider-launch exit $launch_exit"
if [ -f "$state/proxy/proxy.log" ]; then
  echo "probe: POST /v1/messages lines in proxy.log: $(grep -c 'POST /v1/messages' "$state/proxy/proxy.log" || true)"
else
  echo "probe: proxy.log not found under $state/proxy"
fi
