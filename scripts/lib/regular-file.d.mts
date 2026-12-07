/** Types of regular-file.mjs (the TypeScript sources import it). */

/**
 * The descriptor of a regular file, opened for reading without waiting for a writer. Throws ENOENT for a missing file and
 * ENOTREG (code) for a path that is not a regular file. The caller closes the descriptor.
 */
export function openRegularFile(path: string): number;

/** The UTF-8 text of a regular file. Fails as openRegularFile does. */
export function readRegularFile(path: string): string;
