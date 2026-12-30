/** Ported from openclaw extensions/oc-path/src/oc-path/yaml/ast.ts (MIT License). */
import type { Document, LineCounter } from "yaml";
export interface YamlAst {
    readonly kind: "yaml";
    readonly raw: string;
    readonly doc: Document.Parsed;
    readonly lineCounter: LineCounter;
}
