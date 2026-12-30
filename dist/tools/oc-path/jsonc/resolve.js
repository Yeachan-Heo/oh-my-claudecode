/** Ported from openclaw extensions/oc-path/src/oc-path/jsonc/resolve.ts (MIT License). */
import { splitOcPathSlots } from "../oc-path.js";
import { resolveJsoncValueOcPath } from "./resolve-value.js";
export function resolveJsoncOcPath(ast, path) {
    if (ast.root === null) {
        return null;
    }
    const segments = splitOcPathSlots(path.section, path.item, path.field);
    if (segments.length === 0) {
        return { kind: "root", node: ast };
    }
    return resolveJsoncValueOcPath(ast.root, segments);
}
