/** Ported from openclaw extensions/oc-path/src/oc-path/parse.ts (MIT License). */
import MarkdownIt from "markdown-it";
import { expectDefined } from "./oc-path.js";
import { isCollection, isMap, isScalar, LineCounter, parseDocument, stringify, } from "yaml";
import { slugify } from "./slug.js";
const FENCE = "---";
const BOM = "﻿";
const md = new MarkdownIt({ html: true });
/**
 * The key is the text before the first colon, which must come on the same line and after at least one character.
 * A linear scan: a regular expression with a lazy key and a run of spaces backtracks quadratically on long items.
 */
export function parseMdItemKeyValue(text) {
    const colon = text.indexOf(":");
    if (colon < 1 || /[\r\n]/.test(text.slice(0, colon))) {
        return undefined;
    }
    const value = text.slice(colon + 1).trim();
    return value === "" ? undefined : { key: text.slice(0, colon).trim(), value };
}
export function parseMd(raw) {
    const withoutBom = raw.startsWith(BOM) ? raw.slice(BOM.length) : raw;
    const lines = withoutBom.split(/\r\n?|\n/);
    const fm = detectFrontmatter(lines);
    const bodyStartIdx = fm === null ? 0 : fm.endLine + 1;
    const bodyLines = lines.slice(bodyStartIdx);
    const bodyFileLine = bodyStartIdx + 1;
    const tokens = md.parse(bodyLines.join("\n"), {});
    const { preamble, blocks } = walkBlocks(tokens, bodyLines, bodyFileLine);
    return {
        kind: "md",
        raw,
        frontmatter: fm?.entries ?? [],
        ...(fm === null ? {} : { frontmatterEndLine: fm.endLine + 1 }),
        preamble,
        blocks,
    };
}
function detectFrontmatter(lines) {
    if (lines.length < 2 || lines.at(0) !== FENCE) {
        return null;
    }
    let closeIndex = -1;
    for (const [offset, line] of lines.slice(1).entries()) {
        if (line === FENCE) {
            closeIndex = offset + 1;
            break;
        }
    }
    if (closeIndex === -1) {
        return null;
    }
    const frontmatter = lines.slice(1, closeIndex);
    const lineCounter = new LineCounter();
    const frontmatterSource = frontmatter.join("\n") + "\n";
    const doc = parseDocument(frontmatterSource, {
        prettyErrors: false,
        lineCounter,
    });
    const entries = [];
    if (doc.errors.length === 0 && isMap(doc.contents)) {
        for (const { key, value } of doc.contents.items) {
            if (!isScalar(key) || !key.range) {
                continue;
            }
            const { line: keyLine, col } = lineCounter.linePos(key.range[0]);
            const source = expectDefined(frontmatter.at(keyLine - 1), "frontmatter key source line");
            if (col === 1 && key.source !== undefined && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key.source)) {
                const capture = source
                    .slice(key.range[1] - key.range[0])
                    .replace(/^\s*:/, "")
                    .trim();
                entries.push({
                    key: key.source,
                    value: isScalar(value)
                        ? scalarText(value)
                        : isCollection(value) && value.flow && value.range
                            ? frontmatterSource
                                .slice(key.range[1], value.range[1])
                                .replace(/^\s*:\s*/, "")
                                .trimEnd()
                            : capture === ""
                                ? stringify(value, { verifyAliasOrder: false }).trimEnd()
                                : unquote(capture),
                    line: keyLine + 1,
                });
            }
        }
        return { entries, endLine: closeIndex };
    }
    for (const [offset, line] of frontmatter.entries()) {
        const m = /^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/.exec(line);
        if (m !== null) {
            const key = expectDefined(m[1], "frontmatter key capture");
            const capture = expectDefined(m[2], "frontmatter value capture").trim();
            const value = capture === "" || BLOCK_SCALAR_HEADER_RE.test(capture)
                ? (readIndentedValue(frontmatter, offset, BLOCK_SCALAR_HEADER_RE.test(capture)) ?? unquote(capture))
                : unquote(capture);
            entries.push({ key, value, line: offset + 2 });
        }
    }
    return { entries, endLine: closeIndex };
}
const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[+-]?\d*|\d*[+-]?)\s*(?:#.*)?$/;
/**
 * The value written on the lines under a key: the indented lines (blank lines included) up to the next line that is neither
 * blank nor indented. A key with an empty value and no indented lines has no value, so it is not parsed.
 */
function readIndentedValue(lines, keyIndex, blockScalar) {
    let end = keyIndex + 1;
    while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end] ?? ""))) {
        end += 1;
    }
    if (end === keyIndex + 1 && !blockScalar) {
        return undefined;
    }
    const tail = lines.slice(keyIndex + 1, end);
    const doc = parseDocument(`${lines[keyIndex]}\n${tail.join("\n")}\n`, { prettyErrors: false });
    const value = doc.errors.length === 0 && isMap(doc.contents) ? doc.contents.items[0]?.value : null;
    if (isScalar(value)) {
        return scalarText(value);
    }
    return value === null || value === undefined
        ? undefined
        : stringify(value, { verifyAliasOrder: false }).trimEnd();
}
function scalarText(value) {
    return typeof value.value === "string" ? value.value : (value.source ?? "");
}
function unquote(value) {
    const doc = parseDocument(value, { prettyErrors: false });
    if (doc.errors.length === 0 && isScalar(doc.contents)) {
        return doc.contents.value === null && doc.contents.source === ""
            ? value
            : scalarText(doc.contents);
    }
    if (doc.errors.length === 0 && doc.contents === null && value.startsWith("#")) {
        return "";
    }
    if (value.length >= 2) {
        const f = value.charCodeAt(0);
        const l = value.charCodeAt(value.length - 1);
        if (f === 34 || f === 39) {
            return f === l ? value.slice(1, -1) : value;
        }
    }
    return value;
}
function walkBlocks(tokens, bodyLines, bodyFileLine) {
    const h2 = [];
    for (const [i, t] of tokens.entries()) {
        if (t.type === "heading_open" && t.tag === "h2" && t.markup === "##" && t.map !== null) {
            const inline = tokens[i + 1];
            h2.push({
                tokenIdx: i,
                lineIdx: expectDefined(t.map.at(0), "heading token map start"),
                text: inline?.content ?? "",
            });
        }
    }
    if (h2.length === 0) {
        return { preamble: bodyLines.join("\n"), blocks: [] };
    }
    const firstHeading = expectDefined(h2.at(0), "non-empty heading list");
    const preamble = bodyLines.slice(0, firstHeading.lineIdx).join("\n");
    const blocks = [];
    for (const [h, heading] of h2.entries()) {
        const nextHeading = h2.at(h + 1);
        const start = heading.lineIdx;
        const end = nextHeading?.lineIdx ?? bodyLines.length;
        const tokenStart = heading.tokenIdx + 3;
        const tokenEnd = nextHeading?.tokenIdx ?? tokens.length;
        const blockTokens = tokens.slice(tokenStart, tokenEnd);
        const items = [];
        for (const [i, t] of blockTokens.entries()) {
            if (t.type !== "list_item_open" || t.map === null) {
                continue;
            }
            let nestedDepth = 0;
            let text = "";
            let textLine = null;
            for (let j = i + 1; j < blockTokens.length; j++) {
                const x = expectDefined(blockTokens[j], "item scan index is in bounds");
                if (x.type === "list_item_close" && nestedDepth === 0) {
                    break;
                }
                if (x.type === "bullet_list_open" || x.type === "ordered_list_open") {
                    nestedDepth++;
                }
                else if (x.type === "bullet_list_close" || x.type === "ordered_list_close") {
                    nestedDepth--;
                }
                else if (x.type === "inline" && nestedDepth === 0 && text === "") {
                    text = x.content;
                    textLine =
                        x.map === null ? null : bodyFileLine + expectDefined(x.map.at(0), "inline source line");
                }
            }
            const kv = parseMdItemKeyValue(text);
            items.push({
                text,
                slug: slugify(kv?.key ?? text),
                line: bodyFileLine + expectDefined(t.map.at(0), "list item token map start"),
                textLine,
                ...(kv === undefined ? {} : { kv }),
            });
        }
        blocks.push({
            heading: heading.text,
            slug: slugify(heading.text),
            line: bodyFileLine + start,
            bodyText: bodyLines.slice(start + 1, end).join("\n"),
            items,
        });
    }
    return { preamble, blocks };
}
