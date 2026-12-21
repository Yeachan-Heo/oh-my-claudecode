// PreToolUse guard of the effect acceptance rules: a call that a rule of .omc/effect-accept.json covers is denied, so the
// effect is performed by effect_commit through the provider (or by the owner), never by the model's own tool call. The
// rules file itself is owner-managed: a model call that writes it is denied too, so a model cannot remove its own guard.

import { join } from 'node:path';
import { EFFECT_ACCEPT_RULES_FILE, findProtectedRule, isEffectRulesWrite, isGuardedToolName, loadEffectAcceptRules } from './effect-accept.mjs';

/**
 * The denial for a call the rules file covers, or undefined when the call may run. A guarded call while the rules file
 * cannot be read is denied: a policy that cannot be read must not be mistaken for a policy that does not exist.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} omcRoot the .omc root, where the rules file lives
 * @returns {{ reason: string } | undefined}
 */
export function evaluateEffectGuard(toolName, toolInput, omcRoot) {
  if (isEffectRulesWrite(toolName, toolInput)) {
    return {
      reason:
        `[EFFECT GUARD] ${toolName} writes ${EFFECT_ACCEPT_RULES_FILE}. The effect rules file is owner-managed: ` +
        'only the owner edits it, so the model cannot remove the guard it applies.',
    };
  }
  if (!isGuardedToolName(toolName)) return undefined;
  const loaded = loadEffectAcceptRules(join(omcRoot, EFFECT_ACCEPT_RULES_FILE));
  if (loaded.error) {
    return {
      reason:
        `[EFFECT GUARD] the effect rules file is invalid: ${loaded.error}. ` +
        `The ${toolName} call was not run; the owner must fix or remove ${EFFECT_ACCEPT_RULES_FILE}.`,
    };
  }
  const rule = findProtectedRule(loaded.rules, toolName, toolInput);
  if (!rule) return undefined;
  return {
    reason:
      `[EFFECT GUARD] this ${toolName} call performs the protected effect kind "${rule.effect_kind}". ` +
      'Do not run it directly: call effect_commit with effect_kind, a unique effect_id and args, so the provider ' +
      'checks its policy and the journal records the receipt. effect_commit needs OMC_EFFECT_ACCEPT=1.',
  };
}