/**
 * Writes one accepted switch into the user's settings.json `env`. Claude Code passes that env to
 * the hook processes too, so the switch reaches them. The settings from before the first switch
 * was written are kept as settings.json.bak; the merge runs in scripts/settings-merge.mjs, which
 * writes the result atomically and reads its input before it replaces it.
 */
import type { WhatsNewEntry } from './types.js';
/** The switch is already set to another value in settings.json; nothing was written. */
export declare class SwitchConflictError extends Error {
}
export declare function writeSwitchToUserSettings(entry: WhatsNewEntry, options?: {
    force?: boolean;
}): void;
