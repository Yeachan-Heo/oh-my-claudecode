/**
 * AI comment detector.
 *
 * Rule adapted from aider (Apache-2.0): a one-line `#`, `//` or `--` comment
 * whose text starts or ends with the word `AI`, with an optional `!` or `?`
 * right after it. Upper case only; `;` is not a comment marker here.
 * Source: aider/aider/watch.py (FileWatcher.ai_comment_pattern) and
 * aider/website/docs/usage/watch.md.
 */
export type AiCommentKind = 'note' | 'action' | 'question';
export interface AiComment {
    file: string;
    line: number;
    text: string;
    kind: AiCommentKind;
}
export interface AiCommentFile {
    file: string;
    content: string;
    comments: readonly AiComment[];
}
export declare function detectAiComments(file: string, content: string): AiComment[];
export declare function stripControl(text: string): string;
/**
 * Builds the prompt for a batch of AI comments. Each comment is shown with
 * CONTEXT_LINES lines of code on both sides; `⋮...` marks skipped lines.
 */
export declare function buildAiCommentPrompt(files: readonly AiCommentFile[]): string;
