import type { OcPath } from "../oc-path.js";
import type { JsonlAst } from "./ast.js";
export declare function resolveJsonlOcPath(ast: JsonlAst, path: OcPath): {
    readonly kind: "root";
    readonly node: JsonlAst;
} | {
    readonly kind: "line";
    readonly node: import("./ast.js").JsonlLine;
} | {
    readonly line: number;
    readonly kind: "object-entry";
    readonly node: import("../jsonc/ast.js").JsoncEntry;
    readonly path: (string | number)[];
} | {
    readonly line: number;
    readonly kind: "value";
    readonly node: import("../jsonc/ast.js").JsoncValue;
    readonly path: (string | number)[];
} | null;
