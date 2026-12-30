/** Reads and writes CI evidence files. Output files are mode 0600. */
export declare function writeOwnerOnlyFile(path: string, content: string): void;
/**
 * Reads a secret input: a regular file with a single link and mode 0600. Node reports mode 0666 or 0444 for every
 * file on Windows, so the mode check is skipped there, as in atomic-write.ts.
 */
export declare function readOwnerOnlyFile(path: string, what: string): string;
/** Reads an evidence document, refusing a missing file or one over the document limit. */
export declare function readDocument(path: string, what: string): string;
