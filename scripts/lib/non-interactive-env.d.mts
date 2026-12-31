export declare const NO_PROMPT_PAIRS: ReadonlyArray<readonly [string, string]>;

export declare function noPromptDefaults(env: NodeJS.ProcessEnv): Array<[string, string]>;

export declare function ensureNonInteractiveEnv(envFile: string | undefined, env?: NodeJS.ProcessEnv): void;
