/**
 * Reads the Claude Code transcripts of a project through the session history targets, for the tuners.
 */
export interface TranscriptFile {
    sessionId: string;
    filePath: string;
}
export interface TranscriptMessage {
    sessionId: string;
    role: 'user' | 'assistant';
    text: string;
    /** Epoch ms of the record, NaN when the record has no valid timestamp. */
    ts: number;
}
export declare function projectTranscriptFiles(projectRoot: string): TranscriptFile[];
export declare function mtimeOf(filePath: string): number;
export declare function readMessages({ sessionId, filePath }: TranscriptFile): TranscriptMessage[];
