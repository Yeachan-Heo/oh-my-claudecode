/**
 * git calls for the instruction branch. Every call takes an argument array (no shell).
 */
export declare const INSTRUCTIONS_BRANCH = "omc/instructions";
export declare const BOT_EMAIL = "omc-instructions@users.noreply.github.com";
/** Author and committer of the commits this module makes. */
export declare const BOT_ENV: NodeJS.ProcessEnv;
interface GitOptions {
    env?: NodeJS.ProcessEnv;
    /** Return the result even when git exits non-zero. */
    allowFailure?: boolean;
}
export declare function runGit(cwd: string, args: readonly string[], options?: GitOptions): {
    status: number;
    stdout: string;
};
export declare function hasOrigin(root: string): boolean;
/** The default branch name: from origin/HEAD when it is set, else `main`. */
export declare function defaultBranch(root: string): string;
/** Fetch `branch` of origin into refs/remotes/origin/<branch>. */
export declare function fetchBranch(root: string, branch: string): void;
/** Whether origin has the instruction branch. When it does, its remote-tracking ref is fetched. */
export declare function fetchInstructionBranch(root: string): boolean;
/**
 * The bytes of `path` at `rev`, or null when the path does not exist there. Bytes, not text: a file that is not
 * UTF-8 must reach the caller as it is, so it can be refused instead of being rewritten with replacement characters.
 */
export declare function showFile(root: string, rev: string, path: string): Buffer | null;
export declare function isAncestor(root: string, ancestor: string, descendant: string): boolean;
export interface BlameLine {
    /** The author e-mail as git writes it, in angle brackets. */
    authorMail: string;
    /** The line's text, without the newline. */
    text: string;
}
/**
 * The lines of `path` at `rev` in file order, each with the author of the commit that last wrote it. Empty when the
 * path does not exist at `rev`.
 */
export declare function blameLines(root: string, rev: string, path: string): BlameLine[];
export {};
