/** Types of preserve-worktree.mjs (the TypeScript sources import it). */

export interface PreserveOptions {
  /** Time for the whole call in milliseconds. Default 15000. */
  budgetMs?: number;
  /** Total bytes of the copies. Default 100 MB. */
  maxBytes?: number;
  /** The arguments after `git clean` when the command is a clean: its removal list decides the dirty state too. */
  cleanArgs?: string[];
  /** The repository the snapshot is stored in. Default: dir itself. */
  commonDirOf?: string;
  /** The directory the command acts on is not known: the snapshot is incomplete. */
  targetUncertain?: boolean;
  /** A git command that acts on the whole work tree: dir is snapshotted from the top of the work tree that holds it. */
  wholeWorktree?: boolean;
  /** Words of a reset or checkout that may name the revision it moves the work tree to: the ignored files that revision tracks are copied. */
  targetWords?: string[];
}

export interface PreserveResult {
  dirty: boolean;
  /** The snapshot directory, or null when nothing was written. */
  path: string | null;
  /** The ref of the stash commit that holds the tracked changes, or null. */
  stashRef: string | null;
  snapshotComplete: boolean;
  incompleteReasons: string[];
  /** True when the newest snapshot already holds this state and was returned instead of a new one. */
  deduplicated: boolean;
}

/** Preserves the changes of dir before a command destroys them. Nothing is removed from or reset in the work tree. */
export function preserveDirtyWorktree(dir: string, options?: PreserveOptions): PreserveResult;

/** The revision word of a reset or checkout that the text does not give: every ignored file of the repository is copied. */
export const UNREAD_REVISION: string;

/** Removes snapshots older than maxAgeDays (default 14) with their refs, in the repository whose common dir is commonDir. */
export function prunePreserved(commonDir: string, maxAgeDays?: number): void;

/** Records the tips of branches that a branch deletion removes. Returns the snapshot path, or null when no repository holds them. */
export function preserveBranchTips(
  dir: string,
  branches: string[],
  options?: { commonDirOf?: string },
): string | null;

/** The switch value: 'on' for '1', 'require' for 'require', 'off' otherwise. */
export function preserveModeFromEnv(value: string | undefined): 'off' | 'on' | 'require';

/** The byte limit from its environment value: a positive integer, else 100 MB. */
export function preserveMaxBytesFromEnv(value: string | undefined): number;
