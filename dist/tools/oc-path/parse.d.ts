import type { AstItem, MdAst } from "./ast.js";
/**
 * The key is the text before the first colon, which must come on the same line and after at least one character.
 * A linear scan: a regular expression with a lazy key and a run of spaces backtracks quadratically on long items.
 */
export declare function parseMdItemKeyValue(text: string): AstItem["kv"];
export declare function parseMd(raw: string): MdAst;
