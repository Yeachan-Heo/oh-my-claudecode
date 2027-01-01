export type WorkIntent = 'work' | 'mention';
export type WorkRefSource = 'prompt' | 'branch' | 'teleport';

/** The switch OMC_WORK_REFS: true only when it is exactly '1'. */
export function workRefsOn(env?: NodeJS.ProcessEnv): boolean;

/** A number a prompt names. `repo` is null when the text names no repository. */
export interface PromptRef {
  number: number;
  repo: string | null;
  intent: WorkIntent;
}

/** The number of a branch name; the repository is filled in by the caller. */
export interface BranchRef {
  number: number;
  repo: null;
  intent: 'work';
}

/** A stored entry. `repo` is always set: the repository name of the session's directory when the ref named none. */
export interface StoredWorkRef {
  number: number;
  repo: string;
  intent: WorkIntent;
  source: WorkRefSource;
  at: string;
}

/** A live entry found on disk. `sessionId` is null for a teleported worktree. */
export interface WorkRefFound {
  sessionId: string | null;
  cwd: string;
  number: number;
  repo: string;
  intent: WorkIntent;
  source: WorkRefSource;
  at: string;
}

/** Another live session that holds the same number. `theirIntent` is that session's intent for the number. */
export interface WorkConflict {
  sessionId: string;
  cwd: string;
  number: number;
  repo: string;
  theirIntent: WorkIntent;
}

export function refFromPrompt(text: string): PromptRef | null;
export function refFromBranch(name: string): BranchRef | null;
export function repoName(directory: string): string;

export function recordWorkRef(args: {
  sessionId: string;
  cwd: string;
  pid: number;
  ref: { number: number; repo?: string | null; intent: WorkIntent; source: WorkRefSource };
}): StoredWorkRef | null;

export function recordWorktreeRef(args: { cwd: string; number: number; repo?: string }): StoredWorkRef | null;

/**
 * The numbers that the teleported worktree holding `directory` names, for the session that works in it. Empty outside a checkout
 * or without a record.
 */
export function worktreeRefsOf(directory: string): Array<Pick<StoredWorkRef, 'number' | 'repo' | 'intent' | 'source'>>;

export function findWorkRefs(filter?: { number?: number; repo?: string }): WorkRefFound[];

/**
 * Keeps a session live at a prompt that names no number. Writes its record only when its pid or directory changed, or a newer record
 * of the same host process exists. A session without a record of its own gets an empty one when another session record of its host
 * process exists; otherwise it writes nothing. Returns true when it wrote.
 */
export function touchWorkSession(args: { sessionId: string; cwd: string; pid: number }): boolean;

export function claimConflicts(args: { sessionId: string; refs: StoredWorkRef[] }): WorkConflict[];
