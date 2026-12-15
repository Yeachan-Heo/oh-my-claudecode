/** Types of regular-file.mjs (the TypeScript sources import it). */

/**
 * The descriptor of a regular file, opened for reading without waiting for a writer. Throws ENOENT for a missing file and
 * ENOTREG (code) for a path that is not a regular file. The caller closes the descriptor.
 */
export function openRegularFile(path: string): number;

/** The UTF-8 text of a regular file. Fails as openRegularFile does. */
export function readRegularFile(path: string): string;

/**
 * Append text to a regular file, created with `mode` when missing. Opened without waiting for a reader: a FIFO with no reader
 * fails with ENXIO, any other path that is not a regular file fails with ENOTREG (or EISDIR for a directory), and nothing is written.
 */
export function appendRegularFile(path: string, text: string, mode?: number): void;

/** Replace the content of a regular file, created with `mode` when missing. Fails as appendRegularFile does. */
export function writeRegularFile(path: string, text: string, mode?: number): void;
