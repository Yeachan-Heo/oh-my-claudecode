/**
 * Reads the new lines of a session transcript (JSONL) and picks the user's words and the trigger lines out of them.
 */
/** The longest candidate text, in characters. */
export declare const MAX_CANDIDATE_CHARS = 500;
/** One run reads at most this many bytes of the transcript: a long backlog keeps its last part only. */
export declare const MAX_READ_BYTES: number;
export interface TranscriptChunk {
    /** The complete lines read, without the empty ones. */
    lines: string[];
    /** The byte offset at which each line of `lines` starts. */
    starts: number[];
    /** The byte offset after the last complete line; the next run starts here. */
    offset: number;
    /** True when the read began after `offset` because the backlog was longer than maxBytes. */
    capped: boolean;
}
/**
 * The complete lines of the transcript after `offset`. A last line without its newline is read by a later run,
 * when it is complete. A transcript that became shorter than `offset` has nothing new: the offset moves to its end.
 * A backlog longer than `maxBytes` is read from its last `maxBytes` only, from the first line break in that window.
 */
export declare function readTranscriptLines(path: string, offset: number, maxBytes?: number): TranscriptChunk;
/**
 * The text of one transcript line that is a user message, as the user wrote it: no host block is cut and no filter is
 * applied. Null for lines that are not a user message, and for meta messages.
 */
export declare function userRawText(line: string): string | null;
/**
 * The user's words of a user message text (see userRawText), with host blocks cut. Null for empty text, pasted text,
 * notices, and messages that still mention untrusted data.
 */
export declare function userWordsOf(raw: string): string | null;
/**
 * The user's words of one transcript line, with host blocks cut. Null for lines that are not a user message,
 * for meta messages, pasted text, notices, and messages that still mention untrusted data.
 */
export declare function userWords(line: string): string | null;
export interface TriggerLine {
    /** The full trimmed line before the character cap, for checks that must see all of it. */
    full: string;
    /** The line, trimmed and cut to MAX_CANDIDATE_CHARS. */
    text: string;
    /** The text the trigger matched. */
    trigger: string;
    /** Character range of `full` in the input text. */
    start: number;
    end: number;
}
/** The lines of the user's words that match a trigger, in order. */
export declare function triggerLines(words: string, triggers: RegExp[]): TriggerLine[];
