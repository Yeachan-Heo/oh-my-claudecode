export type ExternalLlmEnvironment = Record<string, string | undefined>;

/**
 * True when external LLM use is off for this environment. `cwd` is the directory the caller works in (the payload cwd of a hook),
 * or undefined. The project config is read from CLAUDE_PROJECT_DIR, `cwd` and the process working directory, and from the root of
 * the git checkout each of them lies in: either file that disables external use is enough.
 */
export declare function externalLlmDisabled(cwd: string | undefined, env?: ExternalLlmEnvironment): boolean;

/** The same check with the project config read from `projectDirs` only, for a caller whose process serves more than one project. */
export declare function externalLlmDisabledIn(projectDirs: string[], env?: ExternalLlmEnvironment): boolean;
