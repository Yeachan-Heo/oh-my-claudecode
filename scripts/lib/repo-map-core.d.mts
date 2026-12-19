/** Types of repo-map-core.mjs (the TypeScript repo_map tool imports it). */

export interface RankedDef {
  name: string;
  line: number;
  signature: string;
}

export interface RankedRef {
  name: string;
}

export interface RankedFile {
  /** Path relative to the mapped folder, with forward slashes. */
  rel: string;
  defs: RankedDef[];
  refs: RankedRef[];
}

/** Bytes per token of the map budget. */
export const BYTES_PER_TOKEN: number;

export function toPosix(path: string): string;

/** Files changed in the last commits, most recent first, relative to root. */
export function recentGitFiles(root: string): string[];

/** The files that define something, highest rank first. `personal` are the paths the ranking is pulled toward. */
export function orderByRank<T extends RankedFile>(files: T[], personal: Set<string>): T[];

/** Lines of the map in rank order, within the budget in bytes. */
export function renderBody(ranked: RankedFile[], budgetBytes: number): string[];
