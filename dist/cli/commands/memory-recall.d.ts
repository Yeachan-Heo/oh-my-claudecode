/**
 * `omc memory recall-log`: the last rows of the recall shadow log, what OMC_MEMORY_RECALL=on would have injected.
 */
export declare function memoryRecallLogCommand(root: string, options: {
    tail?: string | boolean;
}): number;
