/**
 * Shared helpers for the output and the file paths of the tools: a byte cap for tool text, a path check for tools
 * that read or write project files, and the untrusted frame for text that comes from outside.
 */
export declare const CLI_END = "--- END UNTRUSTED CLI RESPONSE ---";
export declare const CLI_END_ESCAPED = "--- END UNTRUSTED CLI RESPONSE ~~~";
/**
 * Cut `text` to at most `maxBytes` UTF-8 bytes (the note included). A cut text ends with one line that says how many
 * bytes were cut. `dropped` counts the bytes a collector cut before `text` reached here: they count as cut too, so a text
 * that fits is still noted when `dropped` is not 0. A cut never splits a UTF-8 sequence.
 */
export declare function capToolText(text: string, maxBytes: number, dropped?: number): string;
/**
 * The real path of a file that a tool reads or writes. With `insideProject` the file must lie under the real path of
 * the project root (a symlink that points outside it is refused). Without it, the check runs only when tool paths
 * are restricted (security.restrictToolPaths), the same rule as validateToolPath.
 * @throws Error when the path is outside the project, or does not exist.
 */
export declare function resolveToolFile(path: string, options: {
    insideProject: boolean;
    workingDirectory?: string;
}): string;
/**
 * Frame text that comes from outside (a file, a network reply, another CLI) as untrusted data. A closing marker inside
 * the text is changed first, so the frame has one end. Cap the text first (capToolText), counting the frame overhead
 * in the limit.
 */
export declare function frameUntrusted(text: string, meta: {
    tool: string;
    source: string;
}): string;
