/** Ported from openclaw extensions/oc-path/src/oc-path/jsonl/ast.ts (MIT License). */
import type { JsoncValue } from "../jsonc/ast.js";
export interface JsonlAst {
    readonly kind: "jsonl";
    readonly raw: string;
    readonly lines: readonly JsonlLine[];
    readonly lineEnding?: "\r\n" | "\n";
}
export type JsonlLine = {
    readonly kind: "value";
    readonly line: number;
    readonly value: JsoncValue;
    readonly raw: string;
    /** The line holds a JSON value followed by more content; validate refuses it, resolve and find still read the value. */
    readonly trailingInput?: true;
} | {
    readonly kind: "blank";
    readonly line: number;
    readonly raw: string;
} | {
    readonly kind: "malformed";
    readonly line: number;
    readonly raw: string;
};
