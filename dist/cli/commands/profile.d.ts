/**
 * `omc profile`: isolated Claude Code configuration directories.
 *
 * A profile is a directory used as CLAUDE_CONFIG_DIR. It separates config,
 * memory, skills and sessions. It is not a sandbox, and the Claude Console
 * login without an API key is kept outside the config directory, so profiles
 * do not separate it (`omc profile show` says so).
 *
 * Idea from hermes-agent apps/docs/content/en/user-guide/profiles.md (MIT):
 * a profile is a separate home directory, and a clone is built beside the
 * target and published with one rename after credentials are removed.
 */
import { Command } from 'commander';
export interface ProfileCommandDeps {
    /** Runs `omc setup` with CLAUDE_CONFIG_DIR set to the new profile; returns the exit code. */
    runSetup?: (profileDir: string) => number;
}
export declare class ProfileError extends Error {
    readonly exitCode: number;
    constructor(message: string, exitCode: number);
}
export declare function isProfileName(name: string): boolean;
export declare function profilesRoot(env?: NodeJS.ProcessEnv): string;
export declare function activeProfileName(root?: string): string | undefined;
/**
 * Directory for `omc launch`: an explicit --profile wins, then a CLAUDE_CONFIG_DIR
 * set by the caller, then the sticky profile from `omc profile use`. Returns
 * undefined when none applies.
 * @deprecated The --profile flag is deprecated. Removed in the next major; see docs/MIGRATION.md.
 */
export declare function resolveLaunchProfileDir(explicitName: string | undefined): string | undefined;
/**
 * The environment of `omc setup` for a profile. Switches loaded from the default folder's settings.json are removed, so
 * they do not reach the profile. A shell value stays.
 */
export declare function profileSetupEnv(profileDir: string, env?: NodeJS.ProcessEnv, loaded?: ReadonlyMap<string, string>): NodeJS.ProcessEnv;
/** @deprecated The omc profile command and --profile flag are deprecated. Removed in the next major; see docs/MIGRATION.md. */
export declare function profileCommand(deps?: ProfileCommandDeps): Command;
