import type { OcPath } from "../oc-path.js";
import type { YamlAst } from "./ast.js";
export declare function setYamlOcPath(ast: YamlAst, path: OcPath, newValue: unknown): YamlAst;
export declare function insertYamlOcPath(ast: YamlAst, parentPath: OcPath, marker: "+" | {
    kind: "keyed";
    key: string;
} | {
    kind: "indexed";
    index: number;
}, newValue: unknown): YamlAst;
