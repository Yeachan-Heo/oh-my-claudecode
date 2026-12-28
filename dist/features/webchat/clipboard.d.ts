/**
 * The system clipboard for `omc webchat`. The first tool on the PATH is used; the
 * environment variables OMC_WEBCHAT_COPY_CMD and OMC_WEBCHAT_PASTE_CMD replace the
 * search with a shell command (text on stdin for copy, text on stdout for paste).
 */
interface ClipboardTool {
    command: string;
    args: string[];
}
export declare const COPY_TOOLS: ClipboardTool[];
export declare const PASTE_TOOLS: ClipboardTool[];
/**
 * Puts the text on the clipboard. Returns the name of the method used. OSC 52 (the terminal sets the
 * clipboard) is the last resort when no tool is installed, and only on a terminal: elsewhere the sequence reaches nothing.
 */
export declare function copyClipboardText(text: string, cwd: string, env?: NodeJS.ProcessEnv): string;
/**
 * Reads the clipboard text. Throws a WebchatError when no reader is installed, and when the installed reader fails: a reader that fails on every
 * read (no display, no data-control protocol, a clipboard that holds an image) must not look like an empty clipboard.
 */
export declare function readClipboardText(cwd: string, env?: NodeJS.ProcessEnv): string;
export {};
