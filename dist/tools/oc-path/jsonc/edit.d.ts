/** Ported from openclaw extensions/oc-path/src/oc-path/jsonc/edit.ts (MIT License). */
import type { OcPath } from "../oc-path.js";
import type { JsoncAst, JsoncValue } from "./ast.js";
export declare function setJsoncOcPath(ast: JsoncAst, path: OcPath, newValue: JsoncValue): JsoncAst;
export declare function insertJsoncOcPath(ast: JsoncAst, parentPath: OcPath, indexOrKey: number | string, newValue: JsoncValue): JsoncAst;
