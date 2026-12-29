import type { GraphDescriptor } from '../../graph/types.js';
export interface GraphPromptOptions {
    readonly graph: GraphDescriptor;
    /** Working directory of the session: the runs are stored under its .omc/graph-runs. */
    readonly cwd: string;
    readonly prompt: string;
    /** Aborts the run before its next node starts (session/cancel, session/close). */
    readonly signal?: AbortSignal;
}
/**
 * Runs the graph once for the prompt and returns the output of its terminal verification node ('' when that node
 * recorded none). An aborted run throws, and so does a run that did not succeed.
 */
export declare function runGraphPrompt(options: GraphPromptOptions): Promise<string>;
