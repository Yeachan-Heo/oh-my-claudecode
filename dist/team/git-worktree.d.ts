export type TeamWorktreeMode = 'disabled' | 'detached' | 'named';
export interface WorktreeInfo {
    path: string;
    branch: string;
    workerName: string;
    teamName: string;
    createdAt: string;
    repoRoot?: string;
    detached?: boolean;
    created?: boolean;
    reused?: boolean;
    /** Commit the worktree started from. Absent on metadata written before this field existed. */
    baseCommit?: string;
}
export interface EnsureWorkerWorktreeOptions {
    mode?: TeamWorktreeMode;
    baseRef?: string;
    requireCleanLeader?: boolean;
    /**
     * Named mode only: the branch the worker worktree checks out. An existing branch is checked out as it is;
     * a missing one is created from baseRef. Replaces the worker branch omc-team/<team>/<worker>.
     */
    resumeBranch?: string;
}
export interface EnsureWorkerWorktreeResult extends WorktreeInfo {
    mode: TeamWorktreeMode;
    repoRoot: string;
    detached: boolean;
    created: boolean;
    reused: boolean;
}
export interface CleanupTeamWorktreesResult {
    removed: string[];
    preserved: Array<{
        workerName: string;
        path: string;
        reason: string;
    }>;
}
export interface TeamWorktreeCleanupSafety {
    hasEvidence: boolean;
    entries: WorktreeInfo[];
    blockers: Array<{
        workerName: string;
        path: string;
        reason: string;
    }>;
}
export interface WorktreeRootAgentsRestoreResult {
    restored: boolean;
    reason?: string;
}
/** Get canonical native team worktree path for a worker. */
export declare function getWorktreePath(repoRoot: string, teamName: string, workerName: string): string;
/**
 * Resolve the current branch of the repo at cwd (`git branch --show-current`).
 * Throws when cwd is not a git repo or HEAD is detached.
 */
export declare function resolveLeaderBranch(cwd: string): string;
/** Get branch name for a worker. */
export declare function getBranchName(teamName: string, workerName: string): string;
/** OMC_TEAM_STACK_BASE=1 enables stacked task bases (base_task_id). Default off. */
export declare function isStackBaseEnabled(env?: NodeJS.ProcessEnv): boolean;
/**
 * The repository that owns the worktree at wtPath when its `.git` file names a registration other than gitRoot's.
 * Returns the owning common dir, or undefined when the path is not registered elsewhere or the registration its pointer names is gone. Fails closed: an unreadable
 * pointer or an undeterminable gitRoot counts as foreign, so the caller preserves the directory.
 */
export declare function foreignWorktreeRegistration(gitRoot: string, wtPath: string): string | undefined;
/**
 * Refusal reason for running host git inside the worker worktree at wtPath, or undefined when git may run there.
 * The worker controls its `.git`, so git runs there only when `.git` is a regular file whose `gitdir:` pointer names a
 * registration of repoRoot that names this file back. A missing `.git`, a directory, a symlink (including a dangling one) or a pointer to another
 * repository or to a vanished registration, to the main `.git` or to a registration that does not name this file back is refused and returns the offending path.
 */
export declare function untrustedWorktreeGit(repoRoot: string, wtPath: string): string | undefined;
/**
 * Install the generated worker overlay into the root of a native worker worktree.
 * Existing root AGENTS.md content is backed up under leader-owned state so cleanup
 * can safely restore it. Reinstalling preserves the first original backup instead
 * of treating an older managed overlay as user content.
 */
export declare function installWorktreeRootAgents(teamName: string, workerName: string, repoRoot: string, worktreePath: string, overlayContent: string): void;
/**
 * Restore or remove a managed worktree-root AGENTS.md when it is still unchanged.
 * If a worker edited AGENTS.md, leave it and report agents_dirty so cleanup can
 * preserve the worktree instead of overwriting user changes. A link is kept only
 * while it still points at the original target; any other link is agents_dirty.
 */
export declare function restoreWorktreeRootAgents(teamName: string, workerName: string, repoRoot: string, worktreePath?: string): WorktreeRootAgentsRestoreResult;
/** Commit a worker worktree was started from, from the team metadata. Undefined when none is recorded. */
export declare function workerWorktreeBaseCommit(repoRoot: string, teamName: string, workerName: string): string | undefined;
/** The current HEAD commit of a worker worktree, used to record a per-task baseline when the task is claimed. */
export declare function workerWorktreeHead(wtPath: string): string | undefined;
/** The file OMC writes its auto-commit hook into, relative to the worktree root. Worker edits to .claude/settings.json are the worker's own work. */
export declare const CLAUDE_HOOK_SETTINGS_PATH = ".claude/settings.local.json";
/** Changes a worker worktree holds outside its overlay. `error` is git's failure when the status could not be read. */
export interface WorkerWorktreeChangeCheck {
    changed: boolean;
    error?: string;
}
/**
 * Whether a worker worktree has a status entry that `isOverlay` does not name. `isOverlay` gets the entry path and its two-letter
 * status code (`??` for untracked). A git failure counts as a change, so an unreadable worktree never passes as clean, and git's
 * message is returned as the cause.
 */
export declare function workerWorktreeChangesOutside(wtPath: string, isOverlay: (statusPath: string, status: string) => boolean): WorkerWorktreeChangeCheck;
/**
 * Commits the pending work of a worker worktree. `git add -A` stages what the repo does not ignore; then the files OMC writes are
 * unstaged, tracked or not: the `leaveOut` paths. The .omc/state bookkeeping is always left out.
 * Other `.claude/` files are the worker's work and are committed. Exclude pathspecs are not given to `add`: git refuses one that names an
 * ignored path, and that refusal fails the whole add. Returns git's failure message when a step fails, undefined when the work is
 * committed or nothing was pending.
 */
export declare function autoCommitWorkerWorktree(wtPath: string, leaveOut: readonly string[], message: string): string | undefined;
/**
 * Whether the worktree root AGENTS.md still holds the overlay the leader installed, unchanged by the worker. False without a readable
 * install record, so an edit that cannot be verified counts as work.
 */
export declare function isInstalledRootAgentsOverlay(repoRoot: string, teamName: string, workerName: string, wtPath: string): boolean;
/**
 * Whether a worker worktree changed since its baseline commit: a tracked or untracked file differs, or a commit was made after that
 * commit. A task baseline is the worker worktree's HEAD when the task was claimed; without one, the worktree creation commit is used.
 * The root AGENTS.md is the worker overlay the leader installs (installWorktreeRootAgents), so it does not count. Undefined when the
 * baseline commit or the worktree cannot be read: the caller then treats the task as changed.
 */
export declare function workerWorktreeChanged(repoRoot: string, teamName: string, workerName: string, wtPath: string, baseCommitOverride?: string): boolean | undefined;
export declare function normalizeTeamWorktreeMode(value: unknown): TeamWorktreeMode;
/**
 * Ensure a worker worktree exists according to the selected opt-in mode.
 * Disabled mode is a no-op. Existing clean compatible worktrees are reused;
 * dirty or mismatched existing worktrees throw without deleting files.
 */
export declare function ensureWorkerWorktree(teamName: string, workerName: string, repoRoot: string, options?: EnsureWorkerWorktreeOptions): EnsureWorkerWorktreeResult | null;
/** Legacy creation helper: create or reuse a named-branch worker worktree. */
export declare function createWorkerWorktree(teamName: string, workerName: string, repoRoot: string, baseBranch?: string): WorktreeInfo;
interface WorkerRemovalOptions {
    /** The changes of a dirty worktree are preserved by a snapshot before removal (OMC_PRESERVE_DIRTY). */
    dirtyPreserved?: boolean;
}
/**
 * Fast-forward a clean worker worktree onto the completion commit of the base task (baseRef), so a stacked task
 * starts from exactly that commit. Throws stack_base_unavailable when the worktree is missing or dirty, or HEAD and
 * the base commit have diverged. A worktree that already holds the base commit is left as it is. Never rebases or merges.
 */
export declare function advanceWorkerWorktreeToBase(teamName: string, workerName: string, repoRoot: string, baseRef: string): void;
/**
 * Claim check for the worker that owns the base task: its HEAD must already hold the base's completion commit. Its
 * worktree is left as it is, since it may hold the worker's own later commits. Throws stack_base_unavailable otherwise.
 */
export declare function assertWorkerWorktreeHasBase(teamName: string, workerName: string, repoRoot: string, baseRef: string): void;
/**
 * Dry-run validation for worker worktree removal. This does not restore/remove
 * managed root AGENTS.md and does not delete backup state.
 */
export declare function checkWorkerWorktreeRemovalSafety(teamName: string, workerName: string, repoRoot: string, worktreePath?: string, options?: WorkerRemovalOptions): void;
/**
 * Prepare a worker worktree for later removal without deleting the worktree.
 *
 * This is transactional with respect to managed root AGENTS.md overlays: it first
 * validates the overlay is restorable and that no non-overlay files are dirty.
 * Only after that dry-run succeeds does it restore/remove AGENTS.md and delete
 * the backup. If any other dirty file exists, the worker pane/config can remain
 * intact with the managed overlay and backup still available for a later retry.
 */
export declare function prepareWorkerWorktreeForRemoval(teamName: string, workerName: string, repoRoot: string, worktreePath?: string, options?: WorkerRemovalOptions): void;
/** Remove a worker's worktree and branch, preserving dirty worktrees and unmerged commits. */
export declare function removeWorkerWorktree(teamName: string, workerName: string, repoRoot: string, leaderCwd?: string): void;
/** List all worktrees for a team. */
export declare function listTeamWorktrees(teamName: string, repoRoot: string): WorktreeInfo[];
export declare function inspectTeamWorktreeCleanupSafety(teamName: string, repoRoot: string): TeamWorktreeCleanupSafety;
/** Remove all safe worktrees for a team, preserving dirty worktrees and unmerged commits. */
export declare function cleanupTeamWorktrees(teamName: string, repoRoot: string, leaderCwd?: string): CleanupTeamWorktreesResult;
export {};
