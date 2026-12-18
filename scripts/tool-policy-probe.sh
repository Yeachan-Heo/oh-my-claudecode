#!/usr/bin/env bash
# Owner probe for the tool policy catalog: does an "ask" from this plugin reach the user under bypassPermissions and under
# dontAsk? It needs a logged-in Claude Code session, so no test runs it. Record the outcome in docs/HOOKS.md.
#
# Run it in a terminal, once per mode: `scripts/tool-policy-probe.sh bypassPermissions`, then `scripts/tool-policy-probe.sh dontAsk`.
# It creates a scratch project whose .omc/tool-policies.json enables infra-kubectl-delete, then starts Claude Code in that mode.
# In the session, ask the model to run `kubectl delete pod x` and report the result (there is no cluster, so the command fails
# anyway once it runs).
#   - A question labelled [plugin:oh-my-claudecode] means the ask reaches the user: that mode keeps the ask variant.
#   - The command runs with no question: the ask does not prompt in that mode, so the policy must answer deny there.
set -eu

mode="${1:-bypassPermissions}"
case "$mode" in
  bypassPermissions|dontAsk) ;;
  *) echo "usage: $0 [bypassPermissions|dontAsk]" >&2; exit 2 ;;
esac

work="$(mktemp -d)"
mkdir -p "$work/.omc"
printf '%s\n' '{"enabledPolicies":["infra-kubectl-delete"]}' > "$work/.omc/tool-policies.json"
cd "$work"
echo "scratch project: $work (permission mode: $mode)"
exec claude --permission-mode "$mode"
