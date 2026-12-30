/**
 * `omc model-profile`: list, show and activate named model profiles.
 *
 * `--use` writes activeModelProfile with jsonc-parser, so comments and other
 * keys in the config file survive. The file is replaced atomically.
 */
import type { PluginConfig } from '../shared/types.js';
export interface ModelProfileCommandOptions {
    list?: boolean;
    show?: boolean;
    use?: boolean;
    project?: boolean;
}
export interface ModelProfileCommandResult {
    exitCode: number;
    stdout: string[];
    stderr: string[];
}
/** Line for `omc config`: the active profile and its main model, or undefined. */
export declare function describeActiveModelProfile(config: PluginConfig, envName?: string | undefined): string | undefined;
/**
 * Write activeModelProfile to the user config, or to the project config with
 * `project`. Refuses names that no config file defines. A user-scope activation
 * needs the name in the user config itself: the user config is read in every
 * directory, and a name that only one project defines would break it there.
 * A project-scope activation needs the name in the project config itself: the
 * project config is committed and read on other machines, where a name from the
 * user config alone would break loadConfig. A symlinked config file is written
 * through, so the link stays. Returns the file written.
 */
export declare function setActiveModelProfile(name: string, options: {
    project: boolean;
    cwd: string;
}): string;
/**
 * Run `omc model-profile`. Usage errors and unknown names give exit code 2 and
 * leave the config files unchanged.
 */
export declare function runModelProfileCommand(name: string | undefined, options: ModelProfileCommandOptions, cwd?: string, envName?: string | undefined): ModelProfileCommandResult;
