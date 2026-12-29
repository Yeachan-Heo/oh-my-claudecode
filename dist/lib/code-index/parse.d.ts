/**
 * Parsing for the code index: the definitions, identifier references and text windows of a batch of project files.
 * It keeps no state. The refresh runs it in the tool worker (task code-index-parse), or in this process when the worker
 * bundle is missing. A file with a symbol language gets its definitions from extractSymbols (src/lib/symbol-extract.ts);
 * any other text file is cut into windows of WINDOW_LINES lines. Markdown files also yield the names written in
 * backticks, which the graph reads as documented_in edges.
 */
import { type SymbolKind } from '../symbol-extract.js';
export declare const WINDOW_LINES = 40;
export interface ParsedDef {
    name: string;
    kind: SymbolKind;
    line: number;
    endLine: number;
    signature: string;
    parent: string | null;
}
export interface ParsedRef {
    name: string;
    line: number;
}
export interface ParsedWindow {
    startLine: number;
    endLine: number;
    text: string;
}
export interface ParsedFile {
    path: string;
    /** SHA-256 of the file bytes: the key that tells an unchanged file from a changed one. */
    sha256: string;
    mtimeMs: number;
    size: number;
    /** Symbol language, or null for a file without symbol rules. */
    lang: string | null;
    binary: boolean;
    defs: ParsedDef[];
    refs: ParsedRef[];
    docRefs: ParsedRef[];
    windows: ParsedWindow[];
}
/**
 * Parses each file of the batch. A file that cannot be read or parsed is left out of the result, so one bad file does not
 * stop the others; it is tried again by the next refresh, because its stored state does not change.
 */
export declare function parseFileBatch(root: string, paths: string[]): Promise<ParsedFile[]>;
