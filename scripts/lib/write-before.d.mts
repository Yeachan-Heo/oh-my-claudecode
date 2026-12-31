// Types of lib/write-before.mjs for the TypeScript tests.

/** The text of a file before a write: a string, null for a file that did not exist, undefined when the response does not say. */
export function textBeforeWrite(toolResponse: unknown): string | null | undefined;
