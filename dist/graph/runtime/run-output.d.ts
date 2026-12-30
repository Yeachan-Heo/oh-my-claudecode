/**
 * The output of a graph run, read from its journal. The runtime records each node's output_summary in the journal
 * transition that commits the node, so the output survives the process that ran the graph and works for a run that
 * was resumed. Read-only: nothing on disk is created or changed.
 */
/** A run whose directory is missing or cannot be read as a run. */
export declare class RunOutputError extends Error {
}
/**
 * The output the run recorded for the named node (its last successful attempt), or, without a node, for the last
 * node that succeeded. Undefined when that node recorded no output. Throws RunOutputError when the run does not exist
 * or its files are not a readable run.
 */
export declare function readRunOutput(options: {
    readonly runsRoot: string;
    readonly runId: string;
    readonly nodeId?: string;
}): string | undefined;
