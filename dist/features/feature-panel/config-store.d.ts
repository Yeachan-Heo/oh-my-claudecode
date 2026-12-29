/**
 * Reads, sets and removes one key in the three user config files of the feature panel (`ConfigFile`). A write runs under
 * the file's lock and first compares the value the caller saw (`expected`): a mismatch is refused and nothing is written.
 * The file is replaced atomically and keeps its mode, owner, symlink, BOM, line endings, comments and every key this module
 * does not touch. Only user files are resolved here; a project file is never written.
 */
import type { ChangeResult, ConfigFile } from './types.js';
export type ConfigJson = string | number | boolean | null | ConfigJson[] | {
    [key: string]: ConfigJson;
};
/** The value of a key, or absent. */
export type ConfigValue = {
    present: true;
    value: ConfigJson;
} | {
    present: false;
};
/** The value of a key, or the problem that stopped the read. A problem never quotes file content. */
export type ConfigRead = ({
    ok: true;
} & ConfigValue) | {
    ok: false;
    problem: string;
};
/** The outcome of a write, with the statuses of a change result. A message never contains a value. */
export type ConfigWriteResult = Pick<ChangeResult, 'status' | 'message'>;
/** Reads one key (a dotted path such as `codeSimplifier.enabled`). A missing file has no keys. */
export declare function readConfigKey(file: ConfigFile, keyPath: string): ConfigRead;
/** Sets one key to `value`, if the file still holds `expected` for it. A missing file or directory is created. */
export declare function setConfigKey(file: ConfigFile, keyPath: string, value: ConfigJson, expected: ConfigValue): ConfigWriteResult;
/** Removes one key, if the file still holds `expected` for it. A removed key leaves its parent object in place. */
export declare function removeConfigKey(file: ConfigFile, keyPath: string, expected: ConfigValue): ConfigWriteResult;
/** True when the user file a ConfigFile names exists. A path that cannot be resolved counts as existing, so no caller creates it. */
export declare function configFileExists(file: ConfigFile): boolean;
