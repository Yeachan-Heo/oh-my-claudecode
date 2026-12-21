/**
 * `omc delegate check`: the conditions of level 3 (send without a question). A missing or invalid delegate file is an error.
 * The guard switch (OMC_DELEGATE=1) is reported, not required. The sandbox section of the policy file is checked through
 * `omc policy check`: when the policy file is absent the result is `not-checked`, which is not a missing condition.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import type { EvidenceOptions } from '../policy/evidence.js';
import { evaluatePolicyState } from '../policy/state.js';
import { POLICY_INVALID_CHECK } from '../policy/schema.js';
import { DELEGATE_CONFIG_RELATIVE_PATH, loadDelegateConfig, type DelegateLevel } from './schema.js';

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
  /** The level 3 conditions that do not hold: hardBlocks, audit, standing-orders, policy. Empty when ok. */
  missing: string[];
  /** `not-required` below level 3; `not-checked` without a policy file; `checked` when the policy was read. */
  policy: 'not-required' | 'not-checked' | 'checked';
}

/** Throws when there is no delegate file or it is invalid; the caller reports the error. */
export function checkDelegate(options: DelegateCheckOptions): DelegateCheckReport {
  const loaded = loadDelegateConfig(options.cwd);
  if (!loaded.exists) throw new Error(`no ${DELEGATE_CONFIG_RELATIVE_PATH} in this directory`);
  if (loaded.config === null) throw new Error(`${DELEGATE_CONFIG_RELATIVE_PATH} is invalid: ${loaded.findings.join('; ')}`);
  const config = loaded.config;

  const missing: string[] = [];
  let policy: DelegateCheckReport['policy'] = 'not-required';
  if (config.level === 3) {
    policy = 'not-checked';
    if (config.hardBlocks.length === 0) missing.push('hardBlocks');
    if (config.audit !== true) missing.push('audit');
    if (!existsSync(join(options.cwd, STANDING_ORDERS_RELATIVE_PATH))) missing.push('standing-orders');
    const state = evaluatePolicyState(options.cwd, options.evidence);
    if (state !== null) {
      policy = 'checked';
      const sandboxOrInvalid = state.findings.some(
        (finding) => finding.checkId.startsWith('policy/sandbox-') || finding.checkId === POLICY_INVALID_CHECK,
      );
      if (sandboxOrInvalid) missing.push('policy');
    }
  }
  return {
    ok: missing.length === 0,
    level: config.level,
    guard: process.env.OMC_DELEGATE === '1' ? 'on' : 'off',
    missing,
    policy,
  };
}
