/**
 * The `jq` task of the tool worker: one jq run through jq-wasm. Imported by the worker entry only, so jq-wasm is bundled
 * into bridge/tool-worker.cjs and not into the MCP server. The inline build embeds the WebAssembly module, so the bundle
 * needs no separate jq.wasm file.
 */
/** One jq run: the program, the input as JSON text, and the jq options that the callers set. */
export interface JqTaskPayload {
    filter: string;
    input: string;
    raw: boolean;
    compact: boolean;
    slurp: boolean;
    nullInput: boolean;
    /** jq --arg: name to string value. */
    args: Record<string, string>;
    /** jq --argjson: name to JSON text. */
    argjson: Record<string, string>;
}
/** What jq wrote, with jq's exit code (0 on success; 2 usage or input error, 3 compile error, 5 runtime error). */
export interface JqTaskResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}
export declare function runJqTask(payload: JqTaskPayload): Promise<JqTaskResult>;
