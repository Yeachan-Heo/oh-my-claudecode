/** Ported from openclaw extensions/oc-path/src/oc-path/jsonc/ast.ts (MIT License). */
export interface JsoncAst {
    readonly kind: "jsonc";
    readonly raw: string;
    readonly root: JsoncValue | null;
    /** Set when the root value is followed by content the parser skipped (for example `{}}` or `1 2`). Resolve, find and set still read the root; validate refuses it. */
    readonly trailingInput?: true;
}
export type JsoncValue = {
    readonly kind: "object";
    readonly entries: readonly JsoncEntry[];
    readonly line?: number;
} | {
    readonly kind: "array";
    readonly items: readonly JsoncValue[];
    readonly line?: number;
} | {
    readonly kind: "string";
    readonly value: string;
    readonly line?: number;
} | {
    readonly kind: "number";
    readonly value: number;
    readonly source?: string;
    readonly line?: number;
} | {
    readonly kind: "boolean";
    readonly value: boolean;
    readonly line?: number;
} | {
    readonly kind: "null";
    readonly line?: number;
};
export interface JsoncEntry {
    readonly key: string;
    readonly value: JsoncValue;
    readonly line: number;
}
