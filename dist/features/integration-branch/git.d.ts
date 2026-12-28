/**
 * Git process helpers shared by integration-branch planning, status and publication.
 */
export declare const GIT_FETCH_TIMEOUT_MS = 300000;
export declare class IntegrationBranchError extends Error {
    constructor(message: string);
}
export interface GitRun {
    status: number;
    stdout: string;
    stderr: string;
}
/** Run git and return its exit status and output. Throws only when git cannot run or does not finish in time. */
export declare function runGit(cwd: string, args: readonly string[], timeoutMs?: number): GitRun;
/** Run git and return trimmed stdout; a non-zero exit becomes an error with git's own message. */
export declare function git(cwd: string, args: readonly string[], timeoutMs?: number): string;
export declare function repositoryRoot(repoPath: string): string;
export declare function resolveCommit(repo: string, ref: string): string;
export declare function resolveOptionalCommit(repo: string, ref: string): string | null;
export declare function resolveTree(repo: string, commitSha: string): string;
export declare function isAncestor(repo: string, ancestor: string, descendant: string): boolean;
