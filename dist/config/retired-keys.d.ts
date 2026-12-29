/**
 * Retired settings: each one changes nothing, so the config loader, the CLI and scripts/session-start.mjs name it
 * together with its replacement and with what that replacement does not do.
 *
 * One table. scripts/session-start.mjs imports retiredKeyNotice from dist/config/retired-keys.js.
 * Only the raw user and project config files and the environment are checked, never defaults.
 * An entry is listed only when nothing reads it; a setting that still works does not belong here.
 */
export interface RetiredKey {
    /** Dotted config paths (`routing.defaultTier`) or environment variables (`OMC_ROUTING_DEFAULT_TIER`). */
    readonly names: readonly string[];
    /** Which set values count. Absent: any non-empty value counts. Gets the raw value: a JSON value in a file, a string in the environment. */
    readonly when?: (value: unknown) => boolean;
    /** What to use instead. */
    readonly replacement: string;
    /** What the replacement does not do. A plugin-only replacement says so here. */
    readonly notReplaced: string;
}
export interface RetiredKeySources {
    readonly user?: unknown;
    readonly project?: unknown;
    readonly env: Readonly<Record<string, string | undefined>>;
}
export declare const RETIRED_KEYS: readonly RetiredKey[];
/**
 * One line naming each retired setting that is set, with its replacement, or null when none is set.
 * A name set in both files and in the environment is listed once. Values are never printed.
 */
export declare function retiredKeyNotice(sources: RetiredKeySources): string | null;
