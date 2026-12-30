/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */
import { type SandboxHandle, type SandboxProvider } from './spi.js';
/** Claude Code's checkouts, relative to the repository root. They are other worktrees, never sandbox content. */
export declare const CLAUDE_WORKTREES = ".claude/worktrees";
/** Options for a local_worktree provider. */
export interface LocalWorktreeOptions {
    readonly gitTimeoutMs?: number;
}
/** The repository's own worktree: the only parent a local_worktree snapshot is taken from. */
export declare const LOCAL_WORKTREE_HANDLE: SandboxHandle;
/**
 * The key of a sandbox registry: a digest of the worktree's toplevel. Sub-repositories that share a workspace `.omc/`
 * each get their own, so one never lists, resolves or removes another's snapshots and branches.
 */
export declare function registryKeyFor(root: string): string;
/** The registry of one repository. */
export declare function registryPathFor(root: string): string;
export declare function git(cwd: string, args: readonly string[], options?: {
    env?: NodeJS.ProcessEnv;
    input?: string;
    gitDir?: string;
    raw?: boolean;
}): string;
/** The common git directory of the repository `root` belongs to: shared by every checkout and kept after each is removed. */
export declare function commonGitDir(root: string): string;
export declare function repoToplevel(cwd: string): string;
/** The resolved form of a path, or its lexical form when it does not exist (yet). */
export declare function canonicalPath(path: string): string;
export declare function createLocalWorktreeProvider(cwd: string, options?: LocalWorktreeOptions): SandboxProvider;
