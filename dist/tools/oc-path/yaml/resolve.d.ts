/** Ported from openclaw extensions/oc-path/src/oc-path/yaml/resolve.ts (MIT License). */
import { type Document, type Node, type Pair } from "yaml";
import type { OcPath } from "../oc-path.js";
import type { YamlAst } from "./ast.js";
type YamlOcPathMatch = {
    readonly kind: "root";
    readonly node: YamlAst;
} | ({
    readonly node: Node;
    readonly path: readonly unknown[];
} & ({
    readonly kind: "scalar";
    readonly value: unknown;
} | {
    readonly kind: "map";
} | {
    readonly kind: "seq";
} | {
    readonly kind: "pair";
    readonly value: unknown;
}));
export declare function resolveYamlOcPath(ast: YamlAst, path: OcPath): YamlOcPathMatch | null;
export declare function derefYamlNode(doc: Document | undefined, node: unknown): Node | null;
export declare function findYamlMapPair(node: Node, key: string): Pair | undefined;
export declare function resolveYamlPositionalSegment(node: Node, seg: string): string | null;
export {};
