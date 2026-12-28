/** Ported from openclaw extensions/oc-path/src/oc-path/jsonc/parse.ts (MIT License). */
import { type Node as JsoncParserNode } from "jsonc-parser";
import type { JsoncAst } from "./ast.js";
export declare const MAX_JSONC_INPUT_BYTES: number;
export declare function findEffectiveJsoncNode(root: JsoncParserNode, path: readonly (string | number)[]): JsoncParserNode | undefined;
export declare function parseJsonc(raw: string): JsoncAst & {
    oversizedInputBytes?: number;
};
