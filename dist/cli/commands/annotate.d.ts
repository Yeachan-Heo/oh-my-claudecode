import { type LoggerLike } from '../../features/session-history-search/transcript.js';
export interface AnnotateRenderOptions {
    /** `<source> <notes>`: the file to annotate and the notes file; with `lastReply`, only `<notes>`. */
    parts: string[];
    /** Annotate the last assistant reply of `session` instead of a file. */
    lastReply?: boolean;
    session?: string;
    includeSource?: boolean;
    /** A file whose text is shown as generated context, marked as not instructions. */
    context?: string;
    workingDirectory?: string;
}
/**
 * Prints the feedback for a file and its notes. Returns 0, or 2 for any failure (switch off, unreadable file,
 * malformed notes, a line that the file does not have).
 */
export declare function annotateRenderCommand(options: AnnotateRenderOptions, logger?: LoggerLike): Promise<number>;
