/**
 * The repairs of `omc policy fix`. Only narrowing repairs are automatic, and they are written to
 * .claude/settings.local.json and nowhere else: a required deny rule, a permission mode the policy approves, and a
 * denied project server (switched off through disabledMcpjsonServers, not through the allow-list of servers).
 * Every other finding stays a manual finding with the hint of its check.
 */
import { type JsonObject, type PolicyEvidence } from './evidence.js';
import type { PolicyDocument } from './schema.js';
import type { PolicyFinding } from './types.js';
export declare const LOCAL_SETTINGS_RELATIVE_PATH: string;
export type SettingChange = {
    op: 'addToList';
    path: string[];
    values: string[];
} | {
    op: 'set';
    path: string[];
    value: string;
};
export interface FixPlan {
    changes: SettingChange[];
    /** Findings without an automatic repair: the user changes the named source. */
    manual: PolicyFinding[];
}
/** The changes that repair the findings, and the findings a repair cannot reach. */
export declare function planFixes(policy: PolicyDocument, findings: PolicyFinding[], evidence: PolicyEvidence): FixPlan;
/** The settings with the changes applied. Lists gain only the values they do not hold; every other key is kept. */
export declare function applyFixChanges(settings: JsonObject, changes: SettingChange[]): JsonObject;
/** One line for the user: what the change sets. */
export declare function describeChange(change: SettingChange): string;
