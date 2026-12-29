/**
 * Resolve and set an oc:// address on a parsed file. Ported from openclaw extensions/oc-path/src/oc-path/universal.ts
 * (MIT License): the JSON, JSONC, JSONL, YAML and Markdown branches.
 */
import type { MdAst } from "./ast.js";
import type { JsoncAst } from "./jsonc/ast.js";
import type { JsonlAst } from "./jsonl/ast.js";
import type { OcPath } from "./oc-path.js";
import type { YamlAst } from "./yaml/ast.js";
export type OcAst = JsoncAst | JsonlAst | YamlAst | MdAst;
export type OcMatch = {
    readonly kind: "root";
    readonly ast: OcAst;
    readonly line: number;
} | {
    readonly kind: "leaf";
    readonly valueText: string;
    readonly leafType: LeafType;
    readonly line: number;
} | {
    readonly kind: "node";
    readonly descriptor: NodeDescriptor;
    readonly line: number;
} | {
    readonly kind: "insertion-point";
    readonly container: ContainerKind;
    readonly line: number;
};
type LeafType = "string" | "number" | "boolean" | "null";
type NodeDescriptor = "jsonc-object" | "jsonc-array" | "jsonl-line" | "yaml-map" | "yaml-seq" | "md-block" | "md-item";
type ContainerKind = "jsonc-object" | "jsonc-array" | "jsonl-file" | "yaml-map" | "yaml-seq" | "md-file" | "md-frontmatter" | "md-section";
export declare function resolveOcPath(ast: OcAst, path: OcPath): OcMatch | null;
type SetOcPathOptions = {
    /** Parse the value as JSON for a JSON, JSONC or JSONL leaf; without it the value is coerced to the leaf's type. */
    readonly valueJson?: boolean;
};
export declare function setOcPath(ast: OcAst, path: OcPath, value: string, options?: SetOcPathOptions): OcAst;
export {};
