/** Types of private-tags.mjs (the TypeScript learner imports it). */

/**
 * The text without its <private> blocks (case-insensitive, multi-line, nested blocks counted). An unclosed opening tag removes
 * the rest of the text; a closing tag without an opening one stays. Input that is not a string is returned unchanged.
 */
export function stripPrivate<T>(text: T): T;

/**
 * Whether a string, or the JSON form of a value, holds an opening private tag. A value that cannot be serialized counts as
 * private.
 */
export function hasPrivate(value: unknown): boolean;
