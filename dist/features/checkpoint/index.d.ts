/**
 * Workspace checkpoints: snapshot-and-rollback for autonomous runs.
 *
 * A checkpoint is a git "shadow commit": the full working tree (tracked,
 * modified, and untracked-but-not-ignored files) is captured via a
 * temporary index and stored under `refs/omc/checkpoints/<sha>` without
 * touching HEAD, the real index, or the worktree. Rolling back restores
 * the worktree + index from that tree.
 *
 * Design constraints:
 * - Git-first: OMC already requires git for its core workflows, and shadow
 *   commits are the only snapshot mechanism that is cheap (no file copying),
 *   complete (includes untracked files), and safe (nothing outside
 *   refs/omc/ changes at snapshot time). Outside a repository, automatic
 *   checkpoints fall back to a shadow git directory under the OMC state root.
 * - Rollback removes only the files the pre-rollback point holds and the checkpoint lacks, so ignored files and untracked secrets stay.
 *   It requires --force when the working tree is dirty, because it discards uncommitted work.
 *   Every rollback first records a `pre-rollback` point, so it can be undone.
 * - The `.omc/` state directory is never part of an automatic checkpoint and never removed
 *   by a rollback: OMC writes its own state there while the run is active. A sandbox snapshot keeps it (`includeOmcState`).
 */
export declare class CheckpointError extends Error {
    readonly exitCode: number;
    constructor(message: string, exitCode?: number);
}
/**
 * What a snapshot does with a nested repository. `skip` leaves it out (automatic checkpoints, rollback and diffs). `record`
 * stores it as a gitlink, so the caller can check what the snapshot captured and refuse what it cannot restore.
 */
export type NestedRepositoryMode = "skip" | "record";
export interface CheckpointOptions {
    /** Snapshot outside a git repository into a shadow repository under the OMC state root (automatic checkpoints only). */
    readonly shadowFallback?: boolean;
    /** Soft limit for the whole snapshot, in milliseconds. */
    readonly timeoutMs?: number;
    /** Paths relative to the repository toplevel that the checkpoint leaves out, whatever the ignore rules say. */
    readonly exclude?: readonly string[];
    /**
     * Namespace the shadow commit is published under: it is stored at `<refPrefix><commit>`. Defaults to
     * `refs/omc/checkpoints/`, where `list` and rollback look. A caller that keeps its own holders names its own
     * namespace, so dropping its last holder never deletes a ref another caller relies on.
     */
    readonly refPrefix?: string;
    /** Bound on each git call; defaults to 60 s. */
    readonly gitTimeoutMs?: number;
    /** Whether a nested repository is left out of the snapshot (`skip`, the default) or recorded as a gitlink (`record`). */
    readonly nested?: NestedRepositoryMode;
    /**
     * Keeps the OMC state directory (`.omc/`) in the snapshot: its tracked files with their uncommitted changes, and its untracked
     * files that the ignore rules do not cover. Automatic checkpoints leave it out. A sandbox fork restores the whole tree, so a
     * state file missing from it would look deleted, or never have been written.
     */
    readonly includeOmcState?: boolean;
}
/** A nested repository without a commit, which the snapshot cannot record. `path` is its directory, relative to the worktree. */
export declare class UnbornNestedRepositoryError extends CheckpointError {
    readonly path: string;
    constructor(path: string);
}
/**
 * Snapshot the whole working tree (including untracked non-ignored files)
 * as a shadow commit and store it under refs/omc/checkpoints/.
 *
 * Returns the 12-char checkpoint id (abbreviated commit sha). Nested repositories are skipped unless `options.nested` is `record`.
 */
export declare function createCheckpoint(cwd: string, label: string, options?: CheckpointOptions): string;
interface AutomaticPointOptions {
    shadowFallback?: boolean;
    timeoutMs?: number;
}
interface WorkPointOptions extends AutomaticPointOptions {
    /** Untracked files larger than this many bytes stay out of the point, and their paths are returned. */
    readonly maxFileBytes?: number;
}
/**
 * Record the work tree before a program runs, unless one of the newer work points already holds the same tree. Sessions in several
 * worktrees share the refs, so the newest point is often another worktree's. A point that is old, or in the older half of those kept,
 * is not reused: pruning could remove it soon after the program destroyed the work.
 * Returns the untracked files over `maxFileBytes` that the point leaves out. The point is reused only when a recent one holds the same tree
 * and names the same left-out files; otherwise a new point is written, so the list of a point is always the current one.
 */
export declare function recordWorkPoint(cwd: string, label: string, options?: WorkPointOptions): string[];
/** Remove the work points beyond the newest 200 or older than OMC_AUTO_CHECKPOINT_DAYS. Returns the count. */
export declare function pruneWorkPoints(cwd: string, options?: {
    shadowFallback?: boolean;
}): number;
/**
 * Record the first write of a turn of a session. A tree equal to the newest checkpoint of the same session writes no new
 * point: the turn's alias names that point, which holds the state the turn started from. Otherwise the point is written
 * under the label. The alias is set by the first call of the turn only. Returns the checkpoint id the turn points to.
 */
export declare function recordTurnPoint(cwd: string, session: string, turn: number, label: string, options?: AutomaticPointOptions): string;
export interface CheckpointEntry {
    readonly id: string;
    readonly label: string;
    readonly createdAt: string;
}
/** List checkpoints (oldest first) for the enclosing repository, or the shadow repository of the directory. */
export declare function listCheckpoints(cwd: string, options?: {
    shadowFallback?: boolean;
}): CheckpointEntry[];
/**
 * Id of the first automatic checkpoint of a turn. Turn numbers count within one session, so the turn is looked up in one
 * session: the given one, or the only session that has that turn. When several sessions have it, the call refuses and
 * lists them.
 */
export declare function checkpointIdForTurn(cwd: string, turn: number, options?: {
    shadowFallback?: boolean;
    session?: string;
}): string;
/**
 * True when the working tree differs from HEAD (tracked modifications or
 * untracked non-ignored files). Used to gate rollback behind --force.
 */
export declare function isWorktreeDirty(cwd: string, options?: {
    shadowFallback?: boolean;
}): boolean;
/**
 * The local clean and process filters of the repository (`filter.<name>.clean` or `.process`). A snapshot runs them through
 * `git add`, so the automatic checkpoints of a repository that configures one are not taken.
 */
export declare function snapshotFilters(cwd: string, options?: AutomaticPointOptions): string[];
export interface CheckpointChange {
    /**
     * git status letter: A (added in the worktree), M (modified), D (deleted), O (in the worktree, not in the checkpoint because the work point
     * left it out for its size).
     */
    readonly status: string;
    readonly path: string;
}
/**
 * Paths that differ between a checkpoint and the current worktree, untracked non-ignored files included. Untracked secrets are left
 * out, as in an automatic point, so a diff never writes their content into the object store.
 */
export declare function diffCheckpoint(cwd: string, checkpointId: string, options?: {
    shadowFallback?: boolean;
}): CheckpointChange[];
export interface RollbackOptions {
    /** Restore only these paths from the checkpoint; the rest of the worktree stays as it is. */
    readonly paths?: readonly string[];
    readonly shadowFallback?: boolean;
}
/**
 * Restore the worktree and index from a checkpoint.
 *
 * A `pre-rollback <id>` checkpoint of the current state is written first, so the rollback itself can be undone.
 * A full rollback removes the files the pre-rollback point holds and the checkpoint lacks, and nothing else (ignored files, nested repositories and untracked secrets stay)
 * and refuses when the worktree is dirty unless force is set. An untracked file the checkpoint leaves out for its size is never removed
 * and is returned in `kept`. A full rollback also refuses, before anything is written, when a
 * checkpoint path lies in or over a nested repository, which the pre-rollback point does not hold. A path rollback restores
 * only the listed paths; it refuses a listed path the checkpoint leaves out.
 */
export declare function rollbackToCheckpoint(cwd: string, checkpointId: string, force?: boolean, options?: RollbackOptions): RollbackResult;
/** What a rollback did: `kept` names the untracked files it left in place because the checkpoint leaves them out. */
export interface RollbackResult {
    readonly kept: readonly string[];
}
export interface PruneOptions {
    /** Only checkpoints whose label starts with this prefix are pruned, e.g. "auto ". */
    readonly prefix: string;
    /** Keep this many of the newest matching checkpoints. */
    readonly keep: number;
    /** Remove matching checkpoints created at or before this many milliseconds ago. */
    readonly maxAgeMs: number;
    readonly shadowFallback?: boolean;
}
/** Remove checkpoints that match the prefix and are beyond the newest `keep`, or older than `maxAgeMs`. Returns the count. */
export declare function pruneCheckpoints(cwd: string, options: PruneOptions): number;
/**
 * Automatic checkpoint limits from the environment: the newest auto checkpoints kept (OMC_AUTO_CHECKPOINT_KEEP, default 50)
 * and the age in days after which they are removed (OMC_AUTO_CHECKPOINT_DAYS, default 7).
 */
export declare function autoCheckpointLimits(env?: NodeJS.ProcessEnv): {
    keep: number;
    maxAgeMs: number;
};
export {};
