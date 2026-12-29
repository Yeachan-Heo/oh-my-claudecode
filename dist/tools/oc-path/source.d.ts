/** Ported from openclaw extensions/oc-path/src/oc-path/source.ts (MIT License). */
export declare function sourceLineOffset(raw: string, line: number, lineBreaks?: RegExp): number;
export declare function sourceLineEnding(raw: string): "\r\n" | "\n";
export declare function sourceLineEnding(raw: string, standaloneCr: true): "\r\n" | "\n" | "\r";
