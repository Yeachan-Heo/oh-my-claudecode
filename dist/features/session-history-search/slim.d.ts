type TranscriptEntry = Record<string, unknown>;
/**
 * Redaction for a session's text: the known token shapes and the key shapes (API keys, JWTs, NAME=value assignments
 * with a secret-like name). Other secrets are not caught.
 */
export declare function redactSessionText(text: string): string;
/**
 * Parsed entries of a JSONL transcript, read line by line. Malformed lines are skipped. With `maxChars` set, reading
 * stops before the first line that would take the lines read so far past that many characters.
 */
export declare function readTranscriptEntries(filePath: string, maxChars?: number): AsyncGenerator<TranscriptEntry>;
/**
 * The text of a session for a reader that has to fit `budget` characters: user and assistant text,
 * one line per tool call, no thinking, tool results or side threads. Secrets are redacted per turn
 * before the budget is applied, so a cut never leaves a key that was whole before it.
 *
 * Only the newest turns are held: while the file is read, a turn is dropped once the turns after it
 * already fill the budget, which the kept tail never reaches. The result is the same as keeping every turn.
 */
export declare function slimSession(filePath: string, budget: number): Promise<string>;
/** The text blocks of an entry, joined; thinking, tool calls and tool results are left out. */
export declare function textOf(entry: TranscriptEntry): string;
/** The text of the last assistant turn that has text, redacted as session text. */
export declare function lastAssistantText(filePath: string): Promise<string | undefined>;
export {};
