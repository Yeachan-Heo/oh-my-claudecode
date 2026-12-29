/**
 * jq_query: jq with the program built in, so no jq binary is needed. The filter runs in the tool worker (worker/jq-task.ts)
 * under a time limit. Registered in the opt-in group `jq` (OMC_ENABLE_TOOLS=jq, see opt-in-tools.ts). The idea (jq built
 * in, no executable) is from crush; the code here is our own.
 *
 * The same run serves `omc jq` (src/cli/commands/jq.ts): readJqFile and runJq are shared.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
import type { JqTaskPayload, JqTaskResult } from './worker/jq-task.js';
export declare const JQ_DEFAULT_TIMEOUT_MS = 5000;
/** Largest file that jq reads (a file is read whole). */
export declare const JQ_MAX_FILE_BYTES: number;
/** Largest tool text; a longer result is cut and says how many bytes were cut. */
export declare const JQ_OUTPUT_MAX_BYTES: number;
/** Reads a JSON file for jq. The file must be a regular file and its size is checked before it is read. */
export declare function readJqFile(path: string): string;
/** One jq run in the tool worker. Rejects with ToolTaskTimeoutError when the time limit is reached. */
export declare function runJq(payload: JqTaskPayload, timeoutMs: number): Promise<JqTaskResult>;
/** The jq tools of the opt-in group `jq`. */
export declare const jqTools: ToolDef[];
