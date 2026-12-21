/**
 * local_worktree provider: a snapshot is an OMC checkpoint (a git shadow commit that holds tracked and untracked
 * files), a branch is a detached git worktree under `.omc/sandboxes/`. Filesystem only: no process state is captured.
 */
import { type SandboxHandle, type SandboxProvider } from './spi.js';
/** The repository's own worktree: the only parent a local_worktree snapshot is taken from. */
export declare const LOCAL_WORKTREE_HANDLE: SandboxHandle;
/**
 * The key of a sandbox registry: a digest of the worktree's toplevel. Sub-repositories that share a workspace `.omc/`
 * each get their own, so one never lists, resolves or removes another's snapshots and branches.
 */
export declare function registryKeyFor(root: string): string;
/** The registry of one repository. */
export declare function registryPathFor(root: string): string;
export declare function createLocalWorktreeProvider(cwd: string): SandboxProvider;
