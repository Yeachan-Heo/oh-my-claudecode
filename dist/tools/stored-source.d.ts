/**
 * Stored source: the `source` argument of sandbox_run (OMC_STORED_SOURCE=1) names a saved result instead of carrying its text.
 * The kinds are `sha:<sha12>` (the output index: sandbox runs and compressed tool results), `doc:<label>` (store_add) and
 * `agent:<id>` (the saved report of a subagent, OMC_AGENT_RESULT=1). Each is read from the project of the caller only. The text
 * goes to a file that only its owner reads; the program is given the path in OMC_SOURCE, and the file and its directory are
 * removed after the run. Only the output of the program comes back to the model.
 */
export interface StoredSource {
    /** The source as the caller named it, e.g. `sha:<sha12>`. */
    label: string;
    bytes: number;
    text: string;
}
export interface StoredSourceError {
    error: string;
}
type Resolved = StoredSource | StoredSourceError;
/** True when a sandbox_run may take a `source` argument: the switch OMC_STORED_SOURCE=1 is set. */
export declare function storedSourceEnabled(env?: NodeJS.ProcessEnv): boolean;
/** The longest source in bytes: OMC_STORED_SOURCE_MAX_BYTES when it is a positive integer, else 64 MiB. */
export declare function storedSourceMaxBytes(env?: NodeJS.ProcessEnv): number;
/**
 * Resolves a source spec (`sha:<sha12>`, `doc:<label>` or `agent:<id>`) in the project of `projectRoot`. Returns the text and its
 * byte count, or the reason it cannot be read: an unknown kind, a malformed or unknown id, a store that is off, or a source over
 * the limit OMC_STORED_SOURCE_MAX_BYTES.
 */
export declare function resolveStoredSource(spec: string, projectRoot: string): Resolved;
/**
 * Writes `text` to a new file that only its owner can read, runs `action` with the file's path, and removes the file and its
 * directory after it, also when the action throws.
 */
export declare function withSourceFile<T>(text: string, action: (path: string) => Promise<T>): Promise<T>;
export {};
