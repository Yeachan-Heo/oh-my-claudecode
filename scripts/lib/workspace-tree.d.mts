/** Types of workspace-tree.mjs (the TypeScript tests import it). */

export interface WorkspaceTreeOptions {
  /** Scan budget in milliseconds, counted from the call. Zero or less returns null without scanning. */
  deadlineMs?: number;
  /** Paths to leave out, relative to the directory or absolute. */
  skipPaths?: string[];
}

export interface WorkspaceTreeBlock {
  /** The complete `<workspace-tree>` block, at most 700 characters. */
  full: string;
  /** One-line `<workspace-tree>` block, at most 200 characters, with the five newest paths. */
  short: string;
}

/** The layout block of a directory, or null when nothing was listed. */
export function buildWorkspaceTree(directory: string, options?: WorkspaceTreeOptions): WorkspaceTreeBlock | null;
