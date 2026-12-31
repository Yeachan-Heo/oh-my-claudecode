// Types of lib/project-move.mjs for the TypeScript tests and the session start. Only the exports they use are declared.

type Env = Record<string, string | undefined>;

/** One place a project has been kept under: its real path and the state that belongs to it. */
export interface ProjectPlace {
  path: string;
  memoryDir: string | null;
  omcRoot: string | null;
  projectMemory: string | null;
}

/** A moved project whose old places still hold data: the current place, the old places and the memory files left in them. */
export interface ProjectMove {
  to: ProjectPlace;
  sources: ProjectPlace[];
  memoryFiles: number;
}

/** The stats a folder key is taken from; `bigint` stats of the folder. */
export interface FolderStats {
  ino: bigint;
  birthtimeNs: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
}

/**
 * The key of a folder across renames (inode and birth time), or null when the birth time is missing or uncertain: zero, or reported as
 * the change time while the modification time is older.
 */
export function folderKey(stats: FolderStats): string | null;

/**
 * The place of an old path of the project, which may not exist yet or any more, or be a link to the new folder. Only its parent folder
 * is resolved, so a link at the old path is still the old path. `omcRoot` is required: the state root is resolved asynchronously by the
 * caller. `git` is the kind of the folder as the caller knows it (a renamed checkout has no .git folder at its old path); without it,
 * the kind is read from the path. The memory folder comes from the text of the path, whatever the auto memory switches say.
 */
export function placeOf(
  path: string,
  options: { omcRoot: string; env?: Env; git?: boolean },
): ProjectPlace;

/**
 * The proposal to copy memory from old paths of the project of `directory`, or null when nothing moved or nothing is left behind.
 * With `readOnly`, nothing is locked, created or written; the proposal is the one a writing check returns for the same state.
 */
export function checkProjectMove(options: {
  directory: string;
  omcRoot: string;
  env?: Env;
  readOnly?: boolean;
}): ProjectMove | null;

/**
 * Records the answer to a proposal of the project at `root`: 'relocated' removes the settled sources, 'dismissed' silences them in both
 * directions. `from` limits it to the source with that path. Returns false, writing nothing, when there is no record or no matching
 * source; true after the write. Works on an existing record whatever OMC_PROJECT_MOVE is. Throws when the record lock is not taken.
 */
export function settleProjectMove(
  root: string,
  sessionId: string,
  outcome: 'relocated' | 'dismissed',
  options?: { from?: string; env?: Env },
): boolean;
