/**
 * Unified diff of one file change. The changed region is the text between the common prefix and the common suffix
 * of the two versions, which is one hunk: a single-value edit changes one contiguous region. Context is `context` lines.
 * A line without its newline (the last line of a file that does not end in one) is followed by the marker line that
 * `git apply` expects; an empty side of the hunk is written as `-0,0` or `+0,0`. A nonempty diff ends with a newline.
 */
export declare function unifiedDiff(file: string, before: string, after: string, context?: number): string;
