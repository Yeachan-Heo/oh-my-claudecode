import type { JsoncValue } from "../jsonc/ast.js";
import type { OcPath } from "../oc-path.js";
import type { JsonlAst } from "./ast.js";
export declare function setJsonlOcPath(ast: JsonlAst, path: OcPath, newValue: JsoncValue): JsonlAst;
export declare function appendJsonlOcPath(ast: JsonlAst, value: JsoncValue): JsonlAst;
