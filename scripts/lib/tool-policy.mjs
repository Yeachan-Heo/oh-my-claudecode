// Tool policy: the switch files that enable the catalog policies (tool-policy-catalog.mjs), the decision a policy hit gets, and the
// hit log. The hook (pre-tool-enforcer.mjs) and the omc tool-policy command both read this module.

export const CONFIRM_HINT = 'Run it yourself after confirming, or disable the policy.';

const BYPASS_MODES = new Set(['bypassPermissions', 'dontAsk']);

// The decision of a policy hit. A destructive policy's deny becomes ask where a prompt can answer it: in the auto mode, and in the
// default mode while the session is careful. Under bypassPermissions and dontAsk no prompt shows, so the deny stays.
export function decisionFor(policy, decision, { permissionMode = '', careful = false } = {}) {
  if (decision !== 'deny' || policy.category !== 'destructive') return decision;
  if (BYPASS_MODES.has(permissionMode)) return 'deny';
  if (permissionMode === 'auto' || careful) return 'ask';
  return 'deny';
}
