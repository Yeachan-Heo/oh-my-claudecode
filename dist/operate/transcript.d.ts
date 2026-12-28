/**
 * What the last conversation entry is: the assistant's text, a tool call that opens a window for the user to answer
 * (no result yet), an error the provider wrote into the conversation, anything else, or no transcript at all or no
 * conversation entry in its tail. An error row is 'context_full' when its text says the conversation no longer fits, and
 * 'usage_limit' when its apiError is usage_limit_reached.
 */
export type TranscriptEntry = 'assistant_text' | 'window_open' | 'api_error' | 'context_full' | 'usage_limit' | 'other' | 'none';
export interface TranscriptSnapshot {
    size: number;
    mtimeMs: number;
    lastEntry: TranscriptEntry;
}
/** Size, modification time and the kind of the last entry of a transcript (JSONL), or null when it cannot be read. */
export declare function readTranscriptSnapshot(path: string | null): TranscriptSnapshot | null;
