/**
 * Normalization of provider fields into rows. Every text is cleaned with the untrusted-text module, every URL must be
 * http or https, and a date is kept only as a real calendar day. A row without what it needs is not built.
 */
import type { WebRow } from './types.js';
export interface ResultFields {
    title?: unknown;
    url?: unknown;
    snippet?: unknown;
    published?: unknown;
}
/** Text as one line of cleaned host text; a value that is not a string is empty. */
export declare function cleanText(value: unknown): string;
/** The normalized form of an http or https URL, or undefined for any other value. */
export declare function cleanUrl(value: unknown): string | undefined;
/** The day (YYYY-MM-DD) that a date text begins with, or undefined when it does not name a real day. */
export declare function cleanDate(value: unknown): string | undefined;
/** A hit row, or undefined when its URL is not http or https. */
export declare function resultRow(fields: ResultFields): WebRow | undefined;
/** An answer row with its text, or undefined when the text is empty. */
export declare function answerRow(text: unknown): WebRow | undefined;
