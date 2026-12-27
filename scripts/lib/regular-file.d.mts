/** Open a regular file for reading without waiting (O_NONBLOCK); a FIFO or device throws ENOTREG. */
export function openRegularFile(path: string): number;

/** The UTF-8 text of a regular file; a FIFO or device throws ENOTREG instead of blocking. */
export function readRegularFile(path: string): string;

/** Append text to a regular file, creating it with `mode` when missing. */
export function appendRegularFile(path: string, text: string, mode?: number): void;

/** Replace the content of a regular file, creating it with `mode` when missing. */
export function writeRegularFile(path: string, text: string, mode?: number): void;