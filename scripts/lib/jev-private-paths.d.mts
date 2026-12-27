/** Types of jev-private-paths.mjs (the TypeScript resolver imports it). */

/** What a private path becomes. */
export const PRIVATE_PATH_MARKER: string;

/**
 * The entries of OMC_JEV_COMPACT_PRIVATE_PATHS that the mask reads: the first 200 of them, trimmed, in order.
 */
export function privatePathEntries(env: Record<string, string | undefined>): string[];

/**
 * A function that returns its text with the paths of OMC_JEV_COMPACT_PRIVATE_PATHS replaced by PRIVATE_PATH_MARKER, or
 * undefined when the environment lists none. An entry shorter than three characters is skipped, unless `bareDrives` is set
 * and the entry is a bare drive ("C:", "/c", "/mnt/c").
 */
export function privatePathMask(
  env: Record<string, string | undefined>,
  options?: { bareDrives?: boolean; extra?: string[] },
): ((text: string) => string) | undefined;

/** The tool call a tool result belongs to, as pruningExcerpt reads it. */
export interface PruningCall {
  tool?: string;
  input?: unknown;
  cwd?: string;
}

/**
 * The excerpt context-pruning sends for a tool result of `call`: the text with the private paths hidden. While an entry is set
 * (a bare drive counts) it is empty unless the call is a Read of an explicit file path outside every listed path.
 * `literals` are the stored secret literals the text is already masked with; the listed paths are matched in the list masked the same way.
 */
export function pruningExcerpt(
  text: string,
  call: PruningCall | undefined,
  env: Record<string, string | undefined>,
  literals?: readonly string[],
): string;

/**
 * The model name a response names, for the log and for `omc doctor jev`: a name that holds part of the API key of `env` is
 * the withheld placeholder, checked before the cut; otherwise private paths hidden, control characters and runs of white
 * space made one space, cut to 100 characters. Null when the value is not a non-empty string.
 */
export function servedModelForLog(model: unknown, env: Record<string, string | undefined>): string | null;
