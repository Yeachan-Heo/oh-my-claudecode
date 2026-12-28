export interface AdoResult {
    code: number;
    stdout: string;
}
export interface AdoFlags {
    dryRun?: boolean;
    pullOnly?: boolean;
    pushOnly?: boolean;
    reconcile?: boolean;
    /** The conflict rules named by --prefer-ado, --prefer-local and --prefer-newer; at most one. */
    prefer?: string[];
    areaPath?: string;
    iterationPath?: string;
    /** Comma-separated lists, as the flags take them. */
    types?: string;
    states?: string;
}
export interface AdoCommandInput {
    env: NodeJS.ProcessEnv;
    flags: AdoFlags;
    /** The agent named with --agent; the sync works on the main list only. */
    agent?: string;
    /** The session the command works on, or the refusal to print when there is none. */
    session: () => string | AdoResult;
}
export declare function adoCommand(words: string[], input: AdoCommandInput): Promise<AdoResult>;
