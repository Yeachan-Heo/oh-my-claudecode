/**
 * The OMC features that `omc features list|enable|disable` shows and switches. Each group file lists the features and settings
 * of one group; `buildRegistry` joins them and refuses a clash between two entries.
 */
import { type FeatureEntry, type GroupFile, type Registry, type SettingEntry, type Switch } from './types.js';
/** The variable that a switch reads, or undefined when the switch names none. */
export declare function variableOf(sw: Switch): string | undefined;
export type Accepts = (value: string) => boolean;
/**
 * The variables that omc loads from settings.json, each with the test of the values the registry knows. Only features outside the
 * `session` surface count, with their options. A `list` variable takes a comma-separated list of its known items. A value setting
 * or a manual switch with `readByOmc` takes any text that is not blank, and only when its feature is outside the `session` surface.
 * Config and manual switches name no value that the registry knows, so they load nothing. The loader and the panel share this test.
 */
export declare function loadableVariables(features: readonly FeatureEntry[], settings: readonly SettingEntry[]): Map<string, Accepts>;
/**
 * Whether omc loads `name` from settings.json with `value`: a switch or a setting of a command-line or both feature, and a value that
 * the registry knows. The name alone is not enough; the loader rejects any other value.
 */
export declare function loadedBySettings(registry: Registry, name: string, value: unknown): boolean;
/**
 * Whether a feature reads the session layers for `name`: the shell, the project files and settings.json. A session or both feature always
 * does. A command-line feature does only for an env need that the session reads (`readBy: 'session'`), also one inside an `any`.
 */
export declare function readsSessionLayers(feature: FeatureEntry, name: string): boolean;
/** Whether a feature sees the value of `name` that settings.json holds: the session layers, or a value that omc loads. */
export declare function settingsValueSeen(feature: FeatureEntry, registry: Registry, name: string, value: unknown): boolean;
/**
 * Joins the group files into one registry. Throws when two features share an id, or when two switches (or a setting's name)
 * share a variable, and names both owners.
 */
export declare function buildRegistry(files: readonly GroupFile[]): Registry;
/** Every feature, setting and internal name of the group files. Frozen. */
export declare const REGISTRY: Registry;
/** The features of REGISTRY. Frozen. */
export declare const FEATURE_REGISTRY: readonly FeatureEntry[];
