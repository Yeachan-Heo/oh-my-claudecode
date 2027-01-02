/**
 * `omc delegate check`: the conditions of level 3 (send without a question) and the permission rules of the file as it
 * stands, to paste again after an edit. A missing or invalid delegate file is an error. The conditions are a report, not
 * enforcement. The sandbox is read from the Claude settings. The policy file is checked through `omc policy check`: when the
 * policy file is absent the result is `not-checked`, which is not a missing condition. The standing orders, the settings and the
 * policy are read from the directory that holds the delegate file, not from the directory the check runs in.
 */

import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { compile, type PermissionRules } from './compile.js';
import { collectEvidence, effectiveSetting, type EvidenceOptions } from '../policy/evidence.js';
import { evaluatePolicyState } from '../policy/state.js';
import { POLICY_INVALID_CHECK } from '../policy/schema.js';
import { DELEGATE_CONFIG_RELATIVE_PATH, findDelegateConfigPath, loadDelegateConfig, type DelegateLevel } from './schema.js';

export const STANDING_ORDERS_RELATIVE_PATH = join('.omc', 'standing-orders.md');

export interface DelegateCheckOptions {
  cwd: string;
  /** Locations of the configuration files for the policy check; the defaults are the real ones. */
  evidence?: EvidenceOptions;
}

export interface DelegateCheckReport {
  ok: boolean;
  level: DelegateLevel;
  guard: 'on' | 'off';
  /** The level 3 conditions that do not hold: hardBlocks, audit, standing-orders, sandbox, guard, policy. Empty when ok. */
  missing: string[];
  /** One line per hard block that can match no tool. They do not count as hard blocks at level 3. */
  warnings: string[];
  /** `not-required` below level 3; `not-checked` without a policy file; `checked` when the policy was read. */
  policy: 'not-required' | 'not-checked' | 'checked';
  /** The permission rules of the file as it stands now. */
  permissions: PermissionRules;
}

/** Throws when there is no delegate file or it is invalid; the caller reports the error. */
export function checkDelegate(options: DelegateCheckOptions): DelegateCheckReport {
  const path = findDelegateConfigPath(options.cwd);
  if (path === null) throw new Error(`no ${DELEGATE_CONFIG_RELATIVE_PATH} in this directory`);
  // The directory that holds the delegate file is the root of the check: the standing orders, the settings and the policy are read there.
  const root = dirname(dirname(path));
  const loaded = loadDelegateConfig(root);
  if (!loaded.exists) throw new Error(`no ${DELEGATE_CONFIG_RELATIVE_PATH} in this directory`);
  if (loaded.config === null) throw new Error(`${DELEGATE_CONFIG_RELATIVE_PATH} is invalid: ${loaded.findings.join('; ')}`);
  const config = loaded.config;
  const guard = process.env.OMC_DELEGATE === '1' ? 'on' : 'off';

  // A tool name has no white space, so a hard block that is a sentence never refuses a call. Only one permission
  // rule of a built-in tool, as `Bash(git push *)`, may hold some in its parentheses: the rule goes to `permissions.deny`.
  const unmatchable = config.hardBlocks.filter((pattern) => /\s/.test(pattern) && !/^[A-Z][A-Za-z]*\((?!.*\)\s+\w+\().*\)$/.test(pattern));
  const warnings = unmatchable.map((pattern) => `hardBlocks "${pattern}" contains white space and matches no tool`);

  const missing: string[] = [];
  let policy: DelegateCheckReport['policy'] = 'not-required';
  if (config.level === 3) {
    policy = 'not-checked';
    if (config.hardBlocks.length === unmatchable.length) missing.push('hardBlocks');
    if (config.audit !== true) missing.push('audit');
    if (!existsSync(join(root, STANDING_ORDERS_RELATIVE_PATH))) missing.push('standing-orders');
    const evidence = collectEvidence({ cwd: root, ...options.evidence });
    if (effectiveSetting(evidence, ['sandbox', 'enabled'])?.value !== true) missing.push('sandbox');
    if (guard === 'off') missing.push('guard');
    const state = evaluatePolicyState(root, options.evidence);
    if (state !== null) {
      policy = 'checked';
      const sandboxOrInvalid = state.findings.some(
        (finding) => finding.checkId.startsWith('policy/sandbox-') || finding.checkId === POLICY_INVALID_CHECK,
      );
      if (sandboxOrInvalid) missing.push('policy');
    }
  }
  return { ok: missing.length === 0, level: config.level, guard, missing, warnings, policy, permissions: compile(config) };
}
