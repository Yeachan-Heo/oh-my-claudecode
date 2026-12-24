/**
 * The state of the Jev judgment points and of the breaker, as `omc jev status` and the HUD read it. Reading it sends no
 * request, starts no process and parses no log: it reads the environment, the env block of the Claude Code settings
 * file and the breaker file.
 */
import { type BreakerSettings, type OpenBreaker } from '../../../scripts/lib/jev-breaker.mjs';
import { type JevCoreConfig } from './config.js';
export type JevPointState = 'off' | 'shadow' | 'active';
/**
 * The settings file the Jev variables of its env block were read from, and what was found there: `read`, `not found`
 * (no file), or `unreadable`: the file cannot be read, is not valid JSON, is not a JSON object, or its env block is present
 * and is not an object. An unreadable file leaves the configuration unknown, so the doctor stops on it (doctorJevCommand).
 */
export interface JevSettingsFile {
    path: string;
    state: 'read' | 'not found' | 'unreadable';
}
export interface JevPointLiveState {
    name: string;
    state: JevPointState;
}
export interface JevLiveState {
    /** The state of each named point, in the order the names were given. */
    points: JevPointLiveState[];
    /** The breaker settings of this endpoint and key; undefined without OMC_JEV_BREAKER or OMC_JEV_MAX_RPM. */
    breaker: BreakerSettings | undefined;
    /** The breaker that is open at the time of the read, or undefined. */
    open: OpenBreaker | undefined;
}
/** The state of each named point under this configuration. */
export declare function readPointStates(config: JevCoreConfig, names: readonly string[]): JevPointLiveState[];
/** The points and the breaker of this configuration at `now`. A missing or corrupt breaker file is a closed breaker. */
export declare function readJevLiveState(env: NodeJS.ProcessEnv, config: JevCoreConfig, names: readonly string[], now: number): JevLiveState;
/**
 * The environment the Jev commands read: the process environment first, then the variables of the env block of the
 * settings object (see isSettingsEnvName). A variable the process environment sets to a non-empty value keeps it; an
 * unset or empty one takes the settings value, except the key: an empty TYPESAFE_API_KEY stays empty (the hook's
 * takesSettingsValue does the same). Claude Code starts the hooks with the same env block, so both read the same values. The HUD passes the settings object it has already parsed, so the settings file is not read a second time.
 */
export declare function jevEnvironmentFromSettings(processEnv: NodeJS.ProcessEnv, settings: unknown): NodeJS.ProcessEnv;
/**
 * The environment the Jev commands read from the settings file (settings.json in the Claude Code configuration
 * directory, the file the rest of the CLI reads), see jevEnvironmentFromSettings. Project settings
 * (.claude/settings.json) are not read. A settings file that is not a JSON object, or whose env block is present and is
 * not an object, is unreadable: none of its variables are read, and its state says so.
 */
export declare function jevEnvironment(processEnv: NodeJS.ProcessEnv, settingsPath?: string): {
    env: NodeJS.ProcessEnv;
    settingsFile: JevSettingsFile;
};
