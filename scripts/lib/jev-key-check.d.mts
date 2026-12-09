/** Types of jev-key-check.mjs (the TypeScript commands import it). */

/**
 * Whether `text` holds part of the API key: a run of 8 of its characters, white space and control characters aside; a key
 * shorter than 8 characters only as a whole word. A blank or null key holds nothing.
 */
export function holdsPartOfKey(text: string, apiKey: string | null): boolean;

/**
 * What a text that holds part of the API key shows in place of it: the first placeholder candidate that holds no part of the
 * key, or the empty text when none does.
 */
export function withheldText(apiKey: string | null): string;
