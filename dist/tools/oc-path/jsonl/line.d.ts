import type { JsonlAst, JsonlLine } from "./ast.js";
export declare function pickJsonlLine(ast: JsonlAst, addr: string): JsonlLine | null;
export declare function pickJsonlLineIndex(ast: JsonlAst, addr: string): number;
export declare function keepOnlyLineAddressInSection(runs: string[][]): string[][];
