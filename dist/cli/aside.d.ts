export declare const ASIDE_INSTALL_URL = "https://releases.aside.com/install.sh";
export declare const ASIDE_INSTALL_COMMAND = "curl -fsSL https://releases.aside.com/install.sh | bash";
export interface AsideOptions {
    /** Limit for `exec` and prompts. Defaults to 570 s, below the 10-minute Bash ceiling of the host. */
    timeoutMs?: number;
}
/** Candidate absolute paths for the Aside CLI, in priority order. */
export declare function asideCliCandidates(home?: string): string[];
/** First executable Aside CLI: the candidate paths, then PATH. Null when none exists. */
export declare function findAsideCli(home?: string, pathEnv?: string): string | null;
/** `omc aside` entry point. Returns the exit code. */
export declare function asideCommand(args: readonly string[], options?: AsideOptions): Promise<number>;
