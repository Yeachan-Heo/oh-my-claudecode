/**
 * `omc whats-new [--json]` lists switches that wait for a decision and the ones blocked by a
 * missing requirement. `omc whats-new record <id> on|off|later` stores the answer; `on` also writes
 * the switch into the user's settings.json. Nothing here changes routing or gates on its own.
 */
import { type WhatsNewEntry, type WhatsNewRequirement } from '../../features/whats-new/index.js';
export interface WhatsNewCommandOptions {
    manifest?: readonly WhatsNewEntry[];
    requirementMet?: (requirement: WhatsNewRequirement) => boolean;
    currentVersion?: string;
}
export interface WhatsNewCommandResult {
    exitCode: number;
    output: string;
}
export declare function whatsNewList(options: WhatsNewCommandOptions & {
    json?: boolean;
}): WhatsNewCommandResult;
export declare function whatsNewRecord(options: WhatsNewCommandOptions & {
    id: string;
    decision: string;
    force?: boolean;
}): WhatsNewCommandResult;
