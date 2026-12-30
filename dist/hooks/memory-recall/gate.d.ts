/**
 * What the recall hook may look at: the mode and gate switches, whether a prompt is the user's own words,
 * whether it asks about the past, and the text that may leave the process as a query.
 */
/** off: the hook does nothing. shadow: the same path, recorded instead of injected. on: injected. */
export type RecallMode = 'off' | 'shadow' | 'on';
/** escalate: search only for past questions. always: search for every user prompt. */
export type RecallGate = 'escalate' | 'always';
/** OMC_MEMORY_RECALL. Any other value is off. */
export declare function recallMode(env?: NodeJS.ProcessEnv): RecallMode;
/** OMC_MEMORY_RECALL_GATE. Any other value is escalate. */
export declare function recallGate(env?: NodeJS.ProcessEnv): RecallGate;
/** Whether the prompt asks about something that was settled before. */
export declare function isPastQuestion(prompt: string): boolean;
export declare function isNoRecallTurn(prompt: string, env?: NodeJS.ProcessEnv): boolean;
/**
 * The user's words of a prompt, with host blocks cut, or null when the prompt is not words the user typed: a slash
 * command, too short, or a host-generated message. The host rule is the one memory capture applies to the transcript
 * (userWords): host blocks and notices are not the user's words.
 */
export declare function userPromptWords(prompt: string): string | null;
/**
 * Whether the prompt is words the user typed: not a slash command, long enough, and not a host-generated message.
 */
export declare function isUserPrompt(prompt: string): boolean;
/** The text with every secret replaced by `[redacted]`. Used for queries and for captured candidates. */
export declare function redactSecrets(text: string): string;
/**
 * Memory text with stored secret literals and the high-confidence credential shapes masked, before any preview cut or write.
 * The query patterns are not used: they match ordinary words (a long slug, a git hash, `Basic setup`) and would hide them.
 */
export declare function maskMemoryText(text: string, literals: readonly string[]): string;
/**
 * The query sent to search and to the judge: no code blocks, no secrets, at most 512 code points.
 * Secret spans come from two passes over the scanned text, then are merged and each is replaced once. Pass one: the redaction
 * patterns and the high-confidence profile, keeping only spans that start outside every fence, so a match that starts inside
 * code never hides the text after it; stored literals and the cut token are added unchanged. Pass two: the same patterns on
 * the text with each fence replaced by one space, mapped back to the scanned text, so a name before a fence and a value after
 * it are found. A span that crosses a fence stays masked. Runs before truncation.
 */
export declare function sanitizeQuery(prompt: string): string;
