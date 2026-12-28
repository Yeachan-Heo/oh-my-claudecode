/** Ported from openclaw extensions/oc-path/src/oc-path/jsonc/resolve.ts (MIT License). */
import type { OcPath } from "../oc-path.js";
import type { JsoncAst, JsoncEntry, JsoncValue } from "./ast.js";
export type JsoncOcPathMatch = {
    readonly kind: "root";
    readonly node: JsoncAst;
} | {
    readonly kind: "value";
    readonly node: JsoncValue;
} | {
    readonly kind: "object-entry";
    readonly node: JsoncEntry;
};
export declare function resolveJsoncOcPath(ast: JsoncAst, path: OcPath): JsoncOcPathMatch | null;
