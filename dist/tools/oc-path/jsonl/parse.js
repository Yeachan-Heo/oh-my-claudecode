/** Ported from openclaw extensions/oc-path/src/oc-path/jsonl/parse.ts (MIT License). */
import { parseJsonc } from "../jsonc/parse.js";
import { sourceLineEnding } from "../source.js";
export function parseJsonl(raw) {
    const lineEnding = sourceLineEnding(raw);
    let body = raw.endsWith("\r\n") ? raw.slice(0, -2) : raw.endsWith("\n") ? raw.slice(0, -1) : raw;
    body = body.replace(/\r\n/g, "\n");
    const lines = [];
    if (raw.length === 0) {
        return { kind: "jsonl", raw, lines, lineEnding };
    }
    const parts = body.split("\n");
    parts.forEach((lineText, idx) => {
        const lineNo = idx + 1;
        if (lineText.trim().length === 0) {
            lines.push({ kind: "blank", line: lineNo, raw: lineText });
            return;
        }
        const r = parseJsonc(lineText);
        if (r.root === null) {
            lines.push({ kind: "malformed", line: lineNo, raw: lineText });
            return;
        }
        lines.push({
            kind: "value",
            line: lineNo,
            value: r.root,
            raw: lineText,
            ...(r.trailingInput === true ? { trailingInput: true } : {}),
        });
    });
    return { kind: "jsonl", raw, lines, lineEnding };
}
