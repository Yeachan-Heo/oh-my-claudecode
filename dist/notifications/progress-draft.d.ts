/**
 * Progress draft text for a channel stream turn. Pure: the rows are the
 * progress.jsonl rows that scripts/lib/progress-draft.mjs writes, and the reply
 * daemon sends the text. A draft shows the last few tool calls of the turn.
 */
/** One progress.jsonl row as the daemon reads it. Fields a kind does not use are absent. */
export interface ProgressRow {
    kind: string;
    ts?: string;
    tool?: string;
    arg?: string;
    text?: string;
    error?: string;
    /** The hook cut a field to fit its row; a cut end text is replaced by the transcript's text. */
    cut?: boolean;
}
/** The draft shows at most this many lines, the most recent ones. */
export declare const DRAFT_MAX_LINES = 8;
/** A draft line is cut to this many characters. */
export declare const DRAFT_LINE_MAX_CHARS = 120;
/** One line per tool row: "<tool> <argument>". Other kinds draw no line. */
export declare function progressLines(rows: readonly ProgressRow[]): string[];
/**
 * Cuts a line to `max` characters by removing its middle. The end of a long
 * path names the file, so the end stays and the start keeps a short head.
 */
export declare function shortenMiddle(line: string, max?: number): string;
/**
 * Splits a text block into chunks of at most `limit` characters, for a chat message each. A fenced code
 * block that is cut is closed at the end of its chunk and opened again at the start of the next. A table
 * is kept whole when it fits. A block that fits is one chunk.
 */
export declare function chunkBlock(text: string, limit: number): string[];
/** The draft text: the last DRAFT_MAX_LINES tool lines, each cut to DRAFT_LINE_MAX_CHARS. */
export declare function formatProgressDraft(rows: readonly ProgressRow[]): string;
