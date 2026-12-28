/** Reads a JSON object and throws on malformed input, so a broken file is never overwritten. */
export declare function readJsonObjectStrict(path: string): Record<string, unknown>;
export declare function readBytesOrNull(path: string): Buffer | null;
export declare function isRecord(value: unknown): value is Record<string, unknown>;
/**
 * Writes state that can hold user content (copies, entries before a change).
 * The file is readable by its owner only.
 */
export declare function writeProtectedFile(path: string, content: string | Uint8Array): void;
