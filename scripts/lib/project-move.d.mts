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

/** The key of a folder across renames (inode and birth time), or null when the folder has no birth time. */
export function folderKey(stats: { ino: bigint; birthtimeNs: bigint }): string | null;

/** The proposal to copy memory from old paths of the project of `directory`, or null when nothing moved or nothing is left behind. */
export function checkProjectMove(options: { directory: string; omcRoot: string; env?: Env }): ProjectMove | null;

/** Records the answer to a proposal: 'relocated' clears the sources, 'dismissed' silences them in both directions. */
export function settleProjectMove(options: {
  directory: string;
  omcRoot: string;
  env?: Env;
  mode: 'relocated' | 'dismissed';
}): void;
