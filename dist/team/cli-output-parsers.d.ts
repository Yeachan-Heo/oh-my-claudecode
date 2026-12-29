/**
 * Output parsers of the built-in provider contracts.
 */
/**
 * Codex prints JSON lines. Return the content of the last assistant message,
 * or the raw output when no line carries one.
 */
export declare function parseCodexJsonlOutput(rawOutput: string): string;
