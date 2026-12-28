/** Ported from openclaw extensions/oc-path/src/oc-path/jsonl/resolve.ts (MIT License). */
import { resolveJsoncValueOcPath } from "../jsonc/resolve-value.js";
import { splitOcPathSlots } from "../oc-path.js";
import { pickJsonlLine } from "./line.js";
export function resolveJsonlOcPath(ast, path) {
    const head = path.section;
    if (head === undefined) {
        return { kind: "root", node: ast };
    }
    const lineEntry = pickJsonlLine(ast, head);
    if (lineEntry === null) {
        return null;
    }
    if (path.item === undefined && path.field === undefined) {
        return { kind: "line", node: lineEntry };
    }
    if (lineEntry.kind !== "value") {
        return null;
    }
    const match = resolveJsoncValueOcPath(lineEntry.value, splitOcPathSlots(path.item, path.field));
    if (match === null) {
        return null;
    }
    return { ...match, line: lineEntry.line };
}
