/**
 * `omc delegate check`: the conditions of level 3 (send without a question) and the permission rules of the file as it
 * stands, to paste again after an edit. A missing or invalid delegate file is an error. The conditions are a report, not
 * enforcement. The sandbox is read from the Claude settings. The policy file is checked through `omc policy check`: when the
 * policy file is absent the result is `not-checked`, which is not a missing condition. The standing orders, the settings and the
 * policy are read from the directory that holds the delegate file, not from the directory the check runs in.
 */
import { type PermissionRules } from './compile.js';
import { type EvidenceOptions } from '../policy/evidence.js';
import { type DelegateLevel } from './schema.js';
export declare const STANDING_ORDERS_RELATIVE_PATH: string;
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
    /** `not-required` below level 3; `not-checked` without a policy file; `checked` when the policy was read. */
    policy: 'not-required' | 'not-checked' | 'checked';
    /** The permission rules of the file as it stands now. */
    permissions: PermissionRules;
}
/** Throws when there is no delegate file or it is invalid; the caller reports the error. */
export declare function checkDelegate(options: DelegateCheckOptions): DelegateCheckReport;
