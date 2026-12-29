/** Ported from openclaw extensions/oc-path/src/oc-path/jsonc/resolve-value.ts (MIT License). */
import type { JsoncEntry, JsoncValue } from "./ast.js";
export declare function resolveJsoncValueOcPath(root: JsoncValue, segments: readonly string[]): {
    readonly kind: "object-entry";
    readonly node: JsoncEntry;
    readonly path: (string | number)[];
} | {
    readonly kind: "value";
    readonly node: JsoncValue;
    readonly path: (string | number)[];
} | null;
export declare function resolveJsoncPositionalSegment(node: JsoncValue, seg: string): string | null;
