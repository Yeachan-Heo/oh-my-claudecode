/**
 * Reads and writes the `env` values of the user's settings.json. Claude Code passes that env to the hook processes too, so a
 * switch reaches them. The settings from before the first write are kept as settings.json.bak; the merge runs in
 * scripts/settings-merge.mjs, which writes the result atomically and reads its input before it replaces it.
 *
 * Messages from this module never carry a value read from the file, and never the output of the merge script.
 */
import type { WhatsNewEntry } from './types.js';
/** The switch is already set to another value in settings.json; nothing was written. */
export declare class SwitchConflictError extends Error {
}
/** The variables whose items name tool groups. The tool registry matches a group name without case (scripts/lib/tool-groups.mjs). */
export declare const TOOL_GROUP_VARIABLES: readonly string[];
/** The fingerprint of a value of settings.json, to tell whether it changed after it was read. */
export declare function revisionOf(value: unknown): string;
/**
 * One change to `env` of settings.json. `expected` is the `revisionOf` of the variable as the caller read it. When the file
 * holds another value under the lock, that change is refused and the others still apply.
 */
export type EnvChange = {
    kind: 'value';
    name: string;
    to: string | 'reset';
    expected: string;
} | {
    kind: 'item';
    /** A variable that holds a comma-separated list, e.g. OMC_ENABLE_TOOLS. */
    name: string;
    item: string;
    /**
     * `on` adds the item. `off` removes it. `reset` restores the item's state without the variable: an item of `unsetItems`
     * comes back, any other item is removed. When the list then equals `unsetItems`, the variable is removed. A list left
     * empty is written as an empty text when `unsetItems` is not empty, and removes the variable otherwise.
     */
    to: 'on' | 'off' | 'reset';
    /**
     * Items that work without the variable, e.g. ['inbox']. They make up the list while the variable is absent, and a write
     * for the first time keeps them.
     */
    unsetItems?: readonly string[];
    expected: string;
};
export type EnvChangeStatus = 'changed' | 'unchanged' | 'refused' | 'failed';
export interface EnvChangeResult {
    name: string;
    status: EnvChangeStatus;
    /** Fixed text. It never contains a value from settings.json. */
    message: string;
}
/** The value of `env[name]` in the user's settings.json; undefined when the file or the name is missing. */
export declare function readUserSettingsEnv(name: string): unknown;
/**
 * Applies `changes` to `env` of the user's settings.json in one write. The lock and the read are inside this function: each
 * change is compared with the value that was read before the lock, and a mismatch refuses that change only. Changes to one list
 * fold in order and keep the items they do not name. Returns one result per change, in the same order. Throws when the file cannot
 * be read; a failed write gives `failed` results and leaves the file as it was.
 */
export declare function writeUserSettingsChanges(changes: readonly EnvChange[]): EnvChangeResult[];
export declare function writeSwitchToUserSettings(entry: WhatsNewEntry, options?: {
    force?: boolean;
}): void;
