/** Ported from openclaw extensions/oc-path/src/oc-path/jsonc/parse.ts (MIT License). */
import { parseTree, printParseErrorCode, } from "jsonc-parser";
const MAX_PARSE_DEPTH = 256;
export const MAX_JSONC_INPUT_BYTES = 16 * 1024 * 1024;
export function findEffectiveJsoncNode(root, path) {
    let node = root;
    for (const segment of path) {
        const children = node?.children ?? [];
        if (typeof segment === "number") {
            node = node?.type === "array" ? children[segment] : undefined;
        }
        else {
            const property = children.findLast((child) => child.type === "property" && child.children?.[0]?.value === segment);
            node = node?.type === "object" ? property?.children?.[1] : undefined;
        }
    }
    return node;
}
export function parseJsonc(raw) {
    const inputBytes = Buffer.byteLength(raw, "utf8");
    if (inputBytes > MAX_JSONC_INPUT_BYTES) {
        return { kind: "jsonc", raw, root: null, oversizedInputBytes: inputBytes };
    }
    if (raw.trim().length === 0) {
        return { kind: "jsonc", raw, root: null };
    }
    const parseSource = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
    const errors = [];
    let root = null;
    try {
        // jsonc-parser recurses once per nesting level, so a structure nested deep enough overflows the stack inside parseTree.
        const tree = parseTree(parseSource, errors, {
            allowTrailingComma: true,
            disallowComments: false,
            allowEmptyContent: true,
        });
        const treeEnd = tree ? tree.offset + tree.length : 0;
        if (tree &&
            errors.every((error) => {
                const code = printParseErrorCode(error.error);
                return code === "EndOfFileExpected" || (code === "InvalidSymbol" && error.offset >= treeEnd);
            })) {
            root = nodeToJsoncValue(tree, parseSource, createLineForOffset(parseSource), 0);
        }
    }
    catch {
        // A structure nested beyond the parser stack or MAX_PARSE_DEPTH leaves root null: the file is reported as not parseable.
        root = null;
    }
    if (root === null) {
        return { kind: "jsonc", raw, root };
    }
    // Every error that was accepted above is trailing input, so any error means content after the root value.
    return errors.length > 0
        ? { kind: "jsonc", raw, root, trailingInput: true }
        : { kind: "jsonc", raw, root };
}
function nodeToJsoncValue(node, source, lineForOffset, depth) {
    if (depth > MAX_PARSE_DEPTH) {
        throw new Error(`structural depth exceeded MAX_PARSE_DEPTH (${MAX_PARSE_DEPTH})`);
    }
    const line = lineForOffset(node.offset);
    switch (node.type) {
        case "object":
            return {
                kind: "object",
                line,
                entries: (node.children ?? []).flatMap((child) => {
                    if (child.type !== "property") {
                        return [];
                    }
                    const keyNode = child.children?.[0];
                    const valueNode = child.children?.[1];
                    if (!keyNode || !valueNode) {
                        return [];
                    }
                    return [
                        {
                            key: String(keyNode.value),
                            line: lineForOffset(keyNode.offset),
                            value: nodeToJsoncValue(valueNode, source, lineForOffset, depth + 1),
                        },
                    ];
                }),
            };
        case "array":
            return {
                kind: "array",
                line,
                items: (node.children ?? []).map((child) => nodeToJsoncValue(child, source, lineForOffset, depth + 1)),
            };
        case "string":
            return { kind: "string", value: String(node.value), line };
        case "number": {
            const value = Number(node.value);
            if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
                const token = source.slice(node.offset, node.offset + node.length);
                return { kind: "number", value, source: token, line };
            }
            return { kind: "number", value, line };
        }
        case "boolean":
            return { kind: "boolean", value: Boolean(node.value), line };
        case "null":
            return { kind: "null", line };
        default:
            return { kind: "null", line };
    }
}
function createLineForOffset(raw) {
    const starts = [0];
    for (let i = 0; i < raw.length; i++) {
        if (raw[i] === "\n" || (raw[i] === "\r" && raw[i + 1] !== "\n")) {
            starts.push(i + 1);
        }
    }
    return (offset) => {
        let low = 0;
        let high = starts.length - 1;
        while (low <= high) {
            const mid = Math.floor((low + high) / 2);
            const start = starts[mid] ?? 0;
            if (start <= offset) {
                low = mid + 1;
            }
            else {
                high = mid - 1;
            }
        }
        return Math.max(1, high + 1);
    };
}
