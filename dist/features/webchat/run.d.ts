/**
 * `omc webchat run`: keeps the clipboard in step with the chat.
 *
 * Copies the context once at start and again whenever a listed file changes. Then it
 * reads the clipboard every poll. The first read is a baseline and is never applied.
 * When the text changes and holds at least one block, the changes are listed and the
 * next input line decides: an empty line applies them, anything else skips them.
 */
export declare const COPIED_MESSAGE = "Copied code context to clipboard";
export interface WebchatRunIo {
    buildPack(): string;
    /** Puts the text on the clipboard; returns the method used. */
    copyClipboard(text: string): string;
    readClipboard(): string;
    /** Identity of the listed files; a change means the package is copied again. */
    fileSignature(): string;
    /** The next input line, or null when the input has ended. */
    nextLine(): Promise<string | null>;
    /** True once the input is closed: the run then stops at its next poll. */
    closed?(): boolean;
    log(message: string): void;
    sleep(ms: number): Promise<void>;
}
export interface WebchatRunOptions {
    intervalMs?: number;
    /** Stop after this many polls (tests); unlimited when omitted. */
    maxPolls?: number;
}
export declare function runWebchatLoop(root: string, io: WebchatRunIo, options?: WebchatRunOptions): Promise<void>;
/** Identity of the listed files: path, modification time and size; a missing file has its own identity. */
export declare function fileSignature(root: string, files: string[]): string;
