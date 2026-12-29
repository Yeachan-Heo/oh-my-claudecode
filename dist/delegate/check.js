/**
 * `omc delegate check`: the conditions of level 3 (send without a question) and the permission rules of the file as it
 * stands, to paste again after an edit. A missing or invalid delegate file is an error. The conditions are a report, not
 * enforcement. The sandbox is read from the Claude settings. The policy file is checked through `omc policy check`: when the
 * policy file is absent the result is `not-checked`, which is not a missing condition. The standing orders, the settings and the
 * policy are read from the directory that holds the delegate file, not from the directory the check runs in.
 */
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { compile } from './compile.js';
import { collectEvidence, effectiveSetting } from '../policy/evidence.js';
import { evaluatePolicyState } from '../policy/state.js';
import { POLICY_INVALID_CHECK } from '../policy/schema.js';
import { DELEGATE_CONFIG_RELATIVE_PATH, findDelegateConfigPath, loadDelegateConfig } from './schema.js';
export const STANDING_ORDERS_RELATIVE_PATH = join('.omc', 'standing-orders.md');
/** Throws when there is no delegate file or it is invalid; the caller reports the error. */
export function checkDelegate(options) {
    const path = findDelegateConfigPath(options.cwd);
    if (path === null)
        throw new Error(`no ${DELEGATE_CONFIG_RELATIVE_PATH} in this directory`);
    // The directory that holds the delegate file is the root of the check: the standing orders, the settings and the policy are read there.
    const root = dirname(dirname(path));
    const loaded = loadDelegateConfig(root);
    if (!loaded.exists)
        throw new Error(`no ${DELEGATE_CONFIG_RELATIVE_PATH} in this directory`);
    if (loaded.config === null)
        throw new Error(`${DELEGATE_CONFIG_RELATIVE_PATH} is invalid: ${loaded.findings.join('; ')}`);
    const config = loaded.config;
    const guard = process.env.OMC_DELEGATE === '1' ? 'on' : 'off';
    const missing = [];
    let policy = 'not-required';
    if (config.level === 3) {
        policy = 'not-checked';
        if (config.hardBlocks.length === 0)
            missing.push('hardBlocks');
        if (config.audit !== true)
            missing.push('audit');
        if (!existsSync(join(root, STANDING_ORDERS_RELATIVE_PATH)))
            missing.push('standing-orders');
        const evidence = collectEvidence({ cwd: root, ...options.evidence });
        if (effectiveSetting(evidence, ['sandbox', 'enabled'])?.value !== true)
            missing.push('sandbox');
        if (guard === 'off')
            missing.push('guard');
        const state = evaluatePolicyState(root, options.evidence);
        if (state !== null) {
            policy = 'checked';
            const sandboxOrInvalid = state.findings.some((finding) => finding.checkId.startsWith('policy/sandbox-') || finding.checkId === POLICY_INVALID_CHECK);
            if (sandboxOrInvalid)
                missing.push('policy');
        }
    }
    return { ok: missing.length === 0, level: config.level, guard, missing, policy, permissions: compile(config) };
}
