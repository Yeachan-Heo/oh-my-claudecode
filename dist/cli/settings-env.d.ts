/**
 * Switches that the user sets in settings.json for the `omc` commands.
 *
 * Claude Code passes the `env` of settings.json to sessions and hooks, not to `omc`. At start this module reads the
 * user's settings.json and sets each `cli` or `both` switch, and each `readByOmc` value, that the shell does not set. Project files are never read,
 * so a project cannot switch a command on. The module is the first import of the CLI, so it loads no command module.
 */
import type { FeatureEntry, SettingEntry } from '../features/feature-panel/types.js';
export interface SettingsSwitchInput {
    /** The environment of the process. Loaded values are set here. */
    env: NodeJS.ProcessEnv;
    argv: readonly string[];
    /** The config directory whose settings.json is read. */
    configDir: string;
    features: readonly FeatureEntry[];
    settings: readonly SettingEntry[];
    /** Receives the one fixed line for a file that cannot be read. */
    reportError: (line: string) => void;
}
/**
 * Sets in `input.env` each switch of the user's settings.json that the shell does not set (a shell value wins, also an
 * empty one) and that the registry knows. Returns the switches it set. Nothing happens when OMC_CLI_SKIP_PARSE is set
 * or when the first argument is a hook call.
 */
export declare function loadSettingsSwitches(input: SettingsSwitchInput): Map<string, string>;
/** The switches that the user set in settings.json, by variable name. Set on process.env when the module loads. */
export declare const loadedFromSettings: ReadonlyMap<string, string>;
/** The environment for a child that `omc` starts itself: the loaded switches, overridden by the values of `env`. */
export declare function withLoadedSwitches(loaded: Record<string, string>, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
/**
 * Removes from `env` the switches that were loaded from settings.json, and returns them. A value that changed after the
 * load is left in place. The child of a command that uses another config dir must not get the switches of this one.
 */
export declare function takeLoadedSwitches(env?: NodeJS.ProcessEnv, loaded?: ReadonlyMap<string, string>): Record<string, string>;
