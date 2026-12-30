/**
 * Matching of hunks against the lines of one file. A context or removed line matches exactly first; when no place
 * matches exactly, it matches when it is equal after its trailing spaces are dropped and Unicode punctuation is folded
 * to ASCII. A header line is found the same way, but its indentation is ignored too.
 *
 * Only the changed lines of a hunk are written from the patch. A context line keeps the file's own text.
 */
import { type PatchHunk } from './parser.js';
/**
 * Applies the hunks to the lines of one file and returns the new lines. Hunks apply in order: each one is searched
 * after the place where the previous one ended. `crlf` says the file uses CRLF line ends and `keepEnd` says the file ends
 * with a line break; with CRLF every line but the last ends in a carriage return, and the last one only when `keepEnd`.
 * Nothing is written here; a PatchError means the file cannot be changed.
 */
export declare function applyHunks(lines: string[], hunks: PatchHunk[], label: string, crlf?: boolean, keepEnd?: boolean): string[];
