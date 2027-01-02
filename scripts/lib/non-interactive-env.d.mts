export declare const NO_PROMPT_PAIRS: ReadonlyArray<readonly [string, string]>;

export declare function noPromptDefaults(env: NodeJS.ProcessEnv, cwd?: string): Array<[string, string]>;

export declare function ensureNonInteractiveEnv(envFile: string | undefined, env?: NodeJS.ProcessEnv, cwd?: string): void;
