/**
 * Parsing for the code index: the definitions, identifier references and text windows of a batch of project files.
 * It keeps no state. The refresh runs it in a child process of the tool worker bundle (task code-index-parse), or in this
 * process when the bundle is missing. A file with a symbol language gets its definitions from extractSymbols (src/lib/symbol-extract.ts);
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
/**
 * Parses a fixed fragment as a file with the extension, written into dir (the caller makes and removes dir). The parse child
 * runs it before a file of that extension is skipped: a child that cannot parse this kind of file at all fails the refresh,
 * and only a file that stops the child is skipped. The error of a failed parse is thrown.
 */
export declare function probeFile(dir: string, extension: string): Promise<void>;
/**
 * Parses one file. Unlike parseFileBatch, an error is thrown, not left out: the probe needs the error.
 */
export declare function parseFile(root: string, path: string): Promise<ParsedFile>;
