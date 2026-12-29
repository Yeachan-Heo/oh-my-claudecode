/**
 * Source splicing for Markdown edits and the key and value guards shared by the editors.
 * Ported from openclaw extensions/oc-path/src/oc-path/emit.ts (MIT License).
 */
import type { MdAst } from "./ast.js";
import type { JsoncEntry } from "./jsonc/ast.js";
export declare function replaceMdSource(ast: MdAst, start: number, end: number, replacement: string, update: (shifted: MdAst) => MdAst): MdAst;
export declare function insertMdSource(ast: MdAst, offset: number, text: string, update: (shifted: MdAst, line: number) => MdAst): MdAst;
export declare function emitJsoncObjectEntries<T>(entries: readonly JsoncEntry[], parentPath: string, emit: (entry: JsoncEntry, path: string) => T): T[];
export declare function guardedJsoncKeyPath(key: string, parentPath: string): string;
