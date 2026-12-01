/**
 * OMC HUD - Call Counter
 *
 * Counts the tool, agent and skill calls of a transcript. A call is one
 * tool_use id: transcripts can hold the same block in more than one record.
 *
 * Large transcripts are counted over the whole file. Each run reads only what
 * was appended since the checkpoint saved by an earlier run, and at most a
 * fixed number of bytes, so a long backlog is spread over several renders.
 */
export interface CallCounts {
    toolCallCount: number;
    agentCallCount: number;
    skillCallCount: number;
}
export declare function isAgentTool(name: string): boolean;
export declare function isSkillTool(name: string): boolean;
/** Count a tool_use block unless its id was counted before. */
export declare function countCall(counts: CallCounts, seen: Set<string>, id: string, name: string): void;
/**
 * Count the calls of the whole transcript.
 *
 * @param transcriptPath - Transcript JSONL file
 * @param statePath - Checkpoint file; without it every run starts at byte 0
 * @param maxBytesPerRun - A run stops at the first line end past this budget
 * @param maxLineBytes - Longer lines are skipped, which bounds memory
 * @returns The counts, or null while the checkpoint has not reached the end of
 *   the file, or when the file cannot be read
 */
export declare function countTranscriptCalls(transcriptPath: string, statePath?: string, maxBytesPerRun?: number, maxLineBytes?: number): CallCounts | null;
//# sourceMappingURL=call-counter.d.ts.map