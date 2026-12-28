/**
 * Names the function, method or class that holds each line of a source file, read with ast-grep
 * (@ast-grep/napi, already a dependency). The grep context hook uses it to say where a hit sits.
 * Each line gets its innermost symbol only. Files above MAX_FILE_BYTES and languages without a rule
 * are skipped with a reason; ast-grep that does not load is reported as unavailable.
 */
export declare const MAX_FILE_BYTES: number;
export type EnclosingKind = 'function' | 'class';
export interface EnclosingSymbol {
    name: string;
    kind: EnclosingKind;
    /** 1-based, inclusive. */
    startLine: number;
    /** 1-based, inclusive. */
    endLine: number;
}
export type EnclosingResult = {
    status: 'ok';
    symbols: Map<number, EnclosingSymbol | null>;
} | {
    status: 'skipped';
    reason: 'unsupported' | 'size';
} | {
    status: 'unavailable';
    reason: string;
} | {
    status: 'error';
    reason: string;
};
export declare const AST_GREP_INSTALL_COMMAND = "npm install -g @ast-grep/napi@0.31";
export type AstGrepStatus = {
    available: true;
} | {
    available: false;
    reason: string;
    notInstalled: boolean;
    searched: string;
};
/**
 * Whether ast-grep loads in this process, and the load error when it does not. npmTimeoutMs bounds the npm root -g lookup of the first
 * load in this process (the hook keeps its 1 s default).
 */
export declare function astGrepStatus(options?: {
    npmTimeoutMs?: number;
}): AstGrepStatus;
/**
 * The innermost symbol of each requested line (1-based) of `file`, read as one parse. Synchronous, so a
 * caller with a time budget counts the parse of a file of up to MAX_FILE_BYTES in full.
 */
export declare function enclosingSymbols(file: string, lines: readonly number[]): EnclosingResult;
/** A parse error the grammar recovered from: `line` is 1-based, `column` is 0-based. */
export interface SyntaxErrorAt {
    line: number;
    column: number;
}
export type SyntaxErrorResult = {
    status: 'ok';
    errors: SyntaxErrorAt[];
} | Exclude<EnclosingResult, {
    status: 'ok';
}>;
/**
 * The ERROR nodes of `file`, read as one parse with the same language table, size limit and load rule as
 * enclosingSymbols. A file that parses cleanly gives an empty list.
 */
export declare function syntaxErrorLines(file: string): SyntaxErrorResult;
