/** Types of jev-private-paths.mjs (the TypeScript resolver imports it). */

/** What a private path becomes. */
export const PRIVATE_PATH_MARKER: string;

/**
 * A function that returns its text with the paths of OMC_JEV_COMPACT_PRIVATE_PATHS replaced by
 * PRIVATE_PATH_MARKER, or undefined when the environment lists none.
 */
export function privatePathMask(env: Record<string, string | undefined>): ((text: string) => string) | undefined;

/**
 * The excerpt context-pruning sends for a tool result: empty when filePath is a private path (its name and the start of its
 * text are withheld together), otherwise the text with the private paths hidden.
 */
export function pruningExcerpt(text: string, filePath: string | undefined, env: Record<string, string | undefined>): string;

/**
 * The model name a response names, for the log and for `omc doctor jev`: a name that holds part of the API key of `env` is
 * the withheld placeholder, checked before the cut; otherwise private paths hidden, control characters and runs of white
 * space made one space, cut to 100 characters. Null when the value is not a non-empty string.
 */
export function servedModelForLog(model: unknown, env: Record<string, string | undefined>): string | null;
