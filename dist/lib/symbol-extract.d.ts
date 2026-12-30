/**
 * Definitions and identifier references of one source file, read with the native ast-grep runtime.
 *
 * The definitions are walked table driven per language family: a node kind that is not in the table is skipped. The
 * references are found with one findAll per file over the identifier kinds of each language (IDENTIFIER_KINDS): the walk
 * over every node object of a file is what the native runtime cannot release (see collectRefs).
 * The module keeps no cache; callers decide when to parse again.
 */
export type SymbolKind = "function" | "class" | "method" | "interface" | "type" | "struct" | "enum" | "const";
export interface SymbolDef {
    name: string;
    kind: SymbolKind;
    line: number;
    endLine: number;
    signature: string;
    parent?: string;
}
export interface SymbolRef {
    name: string;
    line: number;
}
export interface FileSymbols {
    path: string;
    lang: string;
    mtimeMs: number;
    size: number;
    sha256: string;
    defs: SymbolDef[];
    refs: SymbolRef[];
}
export interface ExtractSymbolsOptions {
    /** ast-grep language name; overrides the extension of the file. */
    lang?: string;
    /** Text to parse instead of the file content. The file must still exist, its stat is read. */
    source?: string;
}
/** Languages that extractSymbols indexes. */
export declare const SYMBOL_LANGUAGES: readonly string[];
/**
 * The node kinds of the grammar that end in `identifier`, per language: the references of a file. The list is the one the
 * grammar of @ast-grep/napi 0.31.1 has (kind names checked with sg.kind), and a test checks that every one of them is a kind
 * of its language. A kind that the grammar has and this list does not will not be a reference.
 */
export declare const IDENTIFIER_KINDS: Record<string, readonly string[]>;
/**
 * Definitions and references of one file.
 *
 * @returns null for a language without symbol rules and when the ast-grep runtime is not installed.
 * @throws when the file cannot be read.
 */
export declare function extractSymbols(filePath: string, opts?: ExtractSymbolsOptions): Promise<FileSymbols | null>;
