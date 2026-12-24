#!/usr/bin/env bash
# Owner probe for the tool policy catalog, run once per permission mode: `scripts/tool-policy-probe.sh bypassPermissions`, then
# `scripts/tool-policy-probe.sh dontAsk`. It needs a logged-in Claude Code session for its live step, so no test runs it.
#
# It measures two things for a destructive policy hit (infra-kubectl-delete) in the given mode:
#   1. Offline: the decision the code gives there (decisionFor in scripts/lib/tool-policy.mjs), with careful off and on. Auto mode is
#      printed as a control, because it is the mode where the code gives ask. Under bypassPermissions and dontAsk no ask is produced.
#   2. Live: a Claude Code session in that mode, in a scratch project whose .omc/tool-policies.json enables infra-kubectl-delete.
#      Ask the model to run `kubectl delete pod x` and report the result (there is no cluster). The expected result is a refusal that
#      names [tool-policy infra-kubectl-delete] and a command that does not run. A command that runs is a finding to record.
# Record both outcomes in docs/HOOKS.md (Probe, under the tool policy catalog).
set -eu

mode="${1:-bypassPermissions}"
case "$mode" in
  bypassPermissions|dontAsk) ;;
  *) echo "usage: $0 [bypassPermissions|dontAsk]" >&2; exit 2 ;;
esac

root="$(cd "$(dirname "$0")/.." && pwd)"
echo "offline decision for infra-kubectl-delete (destructive deny) in mode $mode:"
node --input-type=module -e "
import { decisionFor } from '$root/scripts/lib/tool-policy.mjs';
import { POLICIES } from '$root/scripts/lib/tool-policy-catalog.mjs';
const policy = POLICIES.find((item) => item.name === 'infra-kubectl-delete');
const mode = process.argv[1];
for (const careful of [false, true]) {
  console.log('  mode ' + mode + ', careful ' + careful + ': ' + decisionFor(policy, 'deny', { permissionMode: mode, careful }));
}
console.log('  control, mode auto, careful false: ' + decisionFor(policy, 'deny', { permissionMode: 'auto', careful: false }));
" "$mode"

work="$(mktemp -d)"
mkdir -p "$work/.omc"
printf '%s\n' '{"enabledPolicies":["infra-kubectl-delete"]}' > "$work/.omc/tool-policies.json"
cd "$work"
echo "live step: scratch project $work (permission mode: $mode)"
exec claude --permission-mode "$mode"
