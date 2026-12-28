import { type AiComment } from './detect.js';
/** `uncommitted`: the line differs from HEAD. `committed`: a commit holds the line (pulled, checked out or merged in). */
export type AiCommentOrigin = 'uncommitted' | 'committed';
/** One batch for a sink: the prompt and the first comment that triggered it. */
export interface AiCommentDelivery {
    prompt: string;
    trigger: AiComment;
    origin: AiCommentOrigin;
}
export interface AiCommentWatchOptions {
    /** Repository root that is watched. */
    root: string;
    /** Omc state root; `<omcRoot>/state/watch/sent.json` records delivered comments. */
    omcRoot: string;
    /** Delivers one batch to the session. Returns false when the delivery failed. */
    deliver: (delivery: AiCommentDelivery) => boolean;
    /** Quiet time before changed files are read. Default 300 ms. */
    debounceMs?: number;
    /** Called once when the watch cannot cover the repository (out of watches or descriptors) and has stopped. */
    onFatal?: () => void;
    /** Also send comments on lines that a commit holds. Default false: only comments on lines that differ from HEAD are sent. */
    includeCommitted?: boolean;
}
export interface AiCommentWatchHandle {
    close(): void;
}
/**
 * Watches the repository and sends each new `AI!`, `AI?` and `AI` comment once. A comment that is still in its
 * file is not sent again when its line moves. A comment that has left its file is forgotten, so the same
 * comment written again is sent again. Notes in the same file travel with it as context. A comment is
 * recorded as sent only after `deliver` succeeds. A comment on a line that HEAD already holds is not sent
 * unless `includeCommitted` is set.
 */
export declare function startAiCommentWatch(options: AiCommentWatchOptions): AiCommentWatchHandle;
/** Sends one prompt to a tmux pane as typed text followed by Enter. Refused, with a message, when the pane runs a shell or tmux does not name its command. */
export declare function deliverToTmuxPane(paneId: string, prompt: string): boolean;
