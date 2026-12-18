/**
 * Shared frontmatter parsing utilities
 *
 * Parses YAML-like frontmatter from markdown files.
 * Used by both the builtin-skills loader and the auto-slash-command executor.
 */
import { stripLeadingUtf8Bom } from "../../scripts/lib/utf8-bom.mjs";
export { stripLeadingUtf8Bom };
/** Remove matching YAML quotes while preserving the scalar's inner whitespace. */
export function unquoteYamlScalar(value) {
    if (value.startsWith('"') && value.endsWith('"'))
        return value.slice(1, -1);
    if (value.startsWith("'") && value.endsWith("'"))
        return value.slice(1, -1).replace(/''/g, "'");
    return value;
}
/** Escape a string for use inside YAML double quotes. */
export function escapeYamlString(value) {
    return value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r");
}
/** Escape a string for use inside YAML single quotes. */
export function escapeYamlSingleQuoted(value) {
    return value.replace(/'/g, "''");
}
/** Decode the YAML string escapes supported by the frontmatter parsers. */
export function unescapeYamlString(value) {
    return value.replace(/\\(\\|"|n|r)/g, (_, ch) => {
        if (ch === "n")
            return "\n";
        if (ch === "r")
            return "\r";
        return ch;
    });
}
/**
 * Remove surrounding single or double quotes from a trimmed value.
 */
export function stripOptionalQuotes(value) {
    const trimmed = value.trim();
    return unquoteYamlScalar(trimmed).trim();
}
/** `|` / `>` block scalar header with optional chomping/indent indicators and comment. */
const BLOCK_SCALAR_HEADER = /^([|>])(?:(?:([+-])([1-9])?)|(?:([1-9])([+-])?))?(?:[ \t]+#.*)?$/;
function parseBlockScalarHeader(rawValue) {
    const match = BLOCK_SCALAR_HEADER.exec(rawValue);
    if (!match)
        return null;
    const chompingIndicator = match[2] ?? match[5];
    const indentIndicator = match[3] ?? match[4];
    return {
        folded: match[1] === ">",
        chomping: chompingIndicator === "+"
            ? "keep"
            : chompingIndicator === "-"
                ? "strip"
                : "clip",
        ...(indentIndicator ? { indentIndicator: Number(indentIndicator) } : {}),
    };
}
function countLeadingYamlSpaces(line) {
    let count = 0;
    while (line[count] === " ")
        count++;
    return count;
}
function isBlankBlockScalarLine(line) {
    return countLeadingYamlSpaces(line) === line.length;
}
function getBlockScalarContentIndent(lines, startIndex, parentIndent, header) {
    if (header.indentIndicator !== undefined) {
        return { value: parentIndent + header.indentIndicator, isDetermined: true };
    }
    let leadingBlankIndent = parentIndent;
    for (let i = startIndex; i < lines.length; i++) {
        const line = lines[i];
        const indent = countLeadingYamlSpaces(line);
        if (isBlankBlockScalarLine(line)) {
            leadingBlankIndent = Math.max(leadingBlankIndent, indent);
            continue;
        }
        if (indent > parentIndent) {
            if (line[indent] === "#" && indent < leadingBlankIndent) {
                return { value: leadingBlankIndent, isDetermined: false };
            }
            return { value: indent, isDetermined: true };
        }
        break;
    }
    return { value: parentIndent + 1, isDetermined: false };
}
/** Read literal/folded block lines and apply YAML chomping to their final breaks. */
function readBlockScalar(blockLines, header, contentIndent) {
    const rows = blockLines.map((line) => {
        const indent = countLeadingYamlSpaces(line);
        if (isBlankBlockScalarLine(line) && !contentIndent.isDetermined)
            return { text: "", moreIndented: false };
        const moreIndented = indent > contentIndent.value || line[contentIndent.value] === "\t";
        return {
            text: line.slice(Math.min(contentIndent.value, indent)),
            moreIndented,
        };
    });
    let value;
    if (header.folded) {
        value = foldBlockScalarRows(rows);
    }
    else {
        value =
            rows.map((row) => row.text).join("\n") + (rows.length > 0 ? "\n" : "");
    }
    if (header.chomping === "keep")
        return value;
    const withoutTrailingBreaks = value.replace(/\n+$/, "");
    if (header.chomping === "strip" || !rows.some((row) => row.text !== ""))
        return withoutTrailingBreaks;
    return `${withoutTrailingBreaks}\n`;
}
function foldBlockScalarRows(rows) {
    let value = "";
    let previous;
    let pendingEmptyLines = 0;
    for (const row of rows) {
        if (row.text === "") {
            pendingEmptyLines++;
            continue;
        }
        if (!previous) {
            value += "\n".repeat(pendingEmptyLines);
        }
        else if (pendingEmptyLines > 0) {
            const preservedBreak = previous.moreIndented || row.moreIndented ? 1 : 0;
            value += "\n".repeat(pendingEmptyLines + preservedBreak);
        }
        else {
            value += previous.moreIndented || row.moreIndented ? "\n" : " ";
        }
        value += row.text;
        previous = row;
        pendingEmptyLines = 0;
    }
    return (value + "\n".repeat(previous ? pendingEmptyLines + 1 : pendingEmptyLines));
}
// Only space and tab separate YAML tokens; a non-breaking space is scalar content.
const isSpace = (char) => char === " " || char === "\t";
/** Index just past the last non-whitespace character before `end`. */
function trimEndIndex(text, end) {
    while (end > 0 && isSpace(text[end - 1]))
        end--;
    return end;
}
/**
 * Start of the longest YAML tag or anchor (`!!str`, `!local`, `&name`,
 * `!<tag:yaml.org,2002:str>`) that ends a token at `end`, searched from `start`, or -1.
 */
function propertyStart(text, start, end) {
    // A tag or anchor holds no flow indicator, so it starts after the last one.
    let last = end - 1;
    while (last >= start && !",[]{}".includes(text[last]))
        last--;
    let found = -1;
    for (let p = last + 1; p < end; p++) {
        if (text[p] === "!" || text[p] === "&") {
            found = p;
            break;
        }
    }
    // A verbatim tag may hold flow indicators, but no `>` before its end.
    if (text[end - 1] === ">") {
        // Bound both searches to this token, not the already processed suffix.
        const token = text.slice(start, end - 1);
        const offset = token.indexOf("!<", token.lastIndexOf(">") + 1);
        if (offset >= 0 && offset + 2 < token.length) {
            const p = start + offset;
            if (found < 0 || p < found)
                found = p;
        }
    }
    return found;
}
/**
 * Drop the YAML tags and anchors, each followed by whitespace, that end `text`
 * (`!!str `, `!local `, `&name `, `!<tag:yaml.org,2002:str> `). It walks back
 * from the end, token by token, so it costs only the length it strips.
 */
function stripNodeProperties(text) {
    let cut = text.length;
    let end = text.length;
    for (;;) {
        const tokenEnd = trimEndIndex(text, end);
        if (tokenEnd === end || tokenEnd === 0)
            break;
        let tokenStart = tokenEnd;
        while (tokenStart > 0 && !isSpace(text[tokenStart - 1]))
            tokenStart--;
        const start = propertyStart(text, tokenStart, tokenEnd);
        if (start < 0)
            break;
        cut = start;
        // A tag that starts inside a token (`[!!str "a"]`) is the first one.
        if (start > tokenStart)
            break;
        end = tokenStart;
    }
    return text.slice(0, cut);
}
/**
 * Whether a quote right after `before` opens a scalar: at the start of the
 * value, after `[`, `{` or `,` (also with the `? ` of an explicit key), after a
 * `:` that whitespace follows, or after a compact collection or alias key.
 */
function opensScalar(before, inMapping) {
    const end = trimEndIndex(before, before.length);
    if (end === 0 || "[{,".includes(before[end - 1]))
        return true;
    if (before[end - 1] === "?") {
        if (!inMapping && end === before.length)
            return false;
        const keyEnd = trimEndIndex(before, end - 1);
        return keyEnd === 0 ? end < before.length : "[{,".includes(before[keyEnd - 1]);
    }
    if (end < before.length && before[end - 1] === ":")
        return true;
    return isCompactKeyColon(before, before.length - 1, inMapping);
}
/** Recognize collection keys and permissive frontmatter forms like `{*k :"v"}`. */
function isCompactKeyColon(text, colon, inMapping) {
    if (text[colon] !== ":")
        return false;
    const keyEnd = trimEndIndex(text, colon);
    if (keyEnd > 0 && "]}".includes(text[keyEnd - 1]))
        return true;
    // In a sequence, an adjacent colon and quote can belong to the alias name.
    if (!inMapping && keyEnd === colon)
        return false;
    // Stop at the previous colon too, so successive probes never rescan a long prefix.
    let start = keyEnd;
    while (start > 0 && !isSpace(text[start - 1]) && !",:[]{}".includes(text[start - 1]))
        start--;
    if (text[start] !== "*" || start + 1 >= keyEnd)
        return false;
    const boundary = trimEndIndex(text, start);
    return boundary > 0 && "[{,".includes(text[boundary - 1]);
}
/** Return the closing quote, or the line length for an unfinished scalar. */
function quotedEnd(value, start) {
    const quote = value[start];
    for (let i = start + 1; i < value.length; i++) {
        if (quote === '"' && value[i] === "\\")
            i++;
        else if (value[i] === quote) {
            if (quote === "'" && value[i + 1] === "'")
                i++;
            else
                return i;
        }
    }
    return value.length;
}
/**
 * Drop a trailing YAML comment from a one-line value. A `#` starts a comment only
 * at the start of the value or after whitespace, and never inside a quoted scalar,
 * so `a#b`, `docs/#x` and `"a #b"` are kept. Each step looks only at the end of
 * the text before it, so a long value is read in linear time.
 */
function stripTrailingComment(value) {
    // Only mappings allow ambiguous compact keys like `?"label"` and `*k:"v"`.
    const flow = [];
    // The `:` right after the last closed quoted key (`{"k": "v"}`), or -1.
    let keyColon = -1;
    // The first whitespace or `>` at or after the last verbatim tag scan.
    let tagScan = -1;
    for (let i = 0; i < value.length; i++) {
        const char = value[i];
        if (char === "[" || char === "{")
            flow.push(char);
        else if (char === "]" || char === "}")
            flow.pop();
        const inMapping = flow[flow.length - 1] === "{";
        // A verbatim tag (`!<tag:example.com,2026:a'b> `) may hold quotes, so skip it whole.
        // It may also sit right after the `:` of a quoted, alias or collection key, as in
        // `{"k":!<tag> 'v'}` or `{[k]:!<tag> 'v'}`.
        if (char === "!" &&
            value[i + 1] === "<" &&
            (i === 0 ||
                isSpace(value[i - 1]) ||
                "[{,".includes(value[i - 1]) ||
                keyColon === i - 1 ||
                isCompactKeyColon(value, i - 1, inMapping))) {
            if (tagScan < i + 2) {
                tagScan = i + 2;
                while (tagScan < value.length && value[tagScan] !== ">" && !isSpace(value[tagScan])) {
                    tagScan++;
                }
            }
            if (tagScan > i + 2 && value[tagScan] === ">") {
                i = tagScan;
                continue;
            }
        }
        if (char === '"' || char === "'") {
            // A quote opens a scalar only where a flow node can start (see opensScalar),
            // or right after the `:` of a quoted key, as in JSON-style `{"k":"v"}`.
            // A tag or anchor may come first (`!!str "a # b"`). In `[a:", b]` the
            // quote is part of the plain scalar `a:"`.
            const before = stripNodeProperties(value.slice(0, i));
            let afterQuotedKey = false;
            if (keyColon >= 0 && keyColon < i) {
                const rest = stripNodeProperties(value.slice(keyColon + 1, i));
                afterQuotedKey = trimEndIndex(rest, rest.length) === 0;
            }
            if (opensScalar(before, inMapping) || afterQuotedKey) {
                const end = quotedEnd(value, i);
                let next = end + 1;
                while (next < value.length && isSpace(value[next]))
                    next++;
                // In `{?": value}`, the quote belongs to the plain key. Only
                // consume a compact `?"key"` when its closing quote precedes `:`.
                if (value[i - 1] === "?" && value[next] !== ":")
                    continue;
                keyColon = value[next] === ":" ? next : -1;
                i = end;
            }
            continue;
        }
        if (char === "#" && (i === 0 || isSpace(value[i - 1]))) {
            return value.slice(0, i).trimEnd();
        }
    }
    return value;
}
/**
 * Parse YAML-like frontmatter from markdown content.
 * Returns { metadata, body } where metadata is a flat string map.
 */
export function parseFrontmatter(content) {
    const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/;
    // Editors on Windows may prepend a UTF-8 BOM, which readFileSync keeps as U+FEFF.
    const match = stripLeadingUtf8Bom(content).match(frontmatterRegex);
    if (!match) {
        return { metadata: {}, body: content };
    }
    const [, yamlContent, body] = match;
    const metadata = {};
    const lines = yamlContent.split(/\r?\n/);
    const rootLine = lines.find((line) => {
        const trimmed = line.trimStart();
        return (trimmed.length > 0 && !trimmed.startsWith("#") && trimmed.includes(":"));
    });
    const rootIndent = rootLine === undefined
        ? undefined
        : rootLine.length - rootLine.trimStart().length;
    let flowDepth = 0;
    let quote = null;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex];
        const trimmed = line.trimStart();
        const indent = line.length - trimmed.length;
        if (flowDepth === 0) {
            if (!trimmed || trimmed.startsWith("#"))
                continue;
            if (indent !== rootIndent)
                continue;
            const colonIndex = line.indexOf(":");
            if (colonIndex === -1)
                continue;
            const key = line.slice(0, colonIndex).trim();
            const rawValue = stripTrailingComment(line.slice(colonIndex + 1).trim());
            const blockHeader = parseBlockScalarHeader(rawValue);
            if (blockHeader) {
                // `key: >-` / `key: |` — the value is the more-indented lines that follow.
                const contentIndent = getBlockScalarContentIndent(lines, lineIndex + 1, rootIndent, blockHeader);
                const blockLines = [];
                while (lineIndex + 1 < lines.length) {
                    const nextLine = lines[lineIndex + 1];
                    const nextIndent = countLeadingYamlSpaces(nextLine);
                    if (!isBlankBlockScalarLine(nextLine) &&
                        nextIndent < contentIndent.value)
                        break;
                    blockLines.push(lines[++lineIndex]);
                }
                metadata[key] = readBlockScalar(blockLines, blockHeader, contentIndent);
                continue;
            }
            metadata[key] = stripOptionalQuotes(rawValue);
        }
        else {
            // Inside an unterminated multiline flow collection ({...} / [...]) every line is a
            // continuation member, never a root mapping key — even when it shares the root
            // indentation. Matches js-yaml, which nests these members under the opener.
        }
        // Track flow collection structure across lines. A root line opens a collection only
        // when its value starts with { or [ (`metadata: {`); a brace appearing later in a
        // plain scalar is literal text, as in js-yaml block context. Continuation lines are
        // scanned fully to find the collection end. Quoted scalars and comments never open
        // or close flow structure.
        let scanFrom = 0;
        if (flowDepth === 0) {
            const colonIndex = line.indexOf(":");
            const valueStart = colonIndex === -1 ? -1 : line.slice(colonIndex + 1).search(/\S/);
            if (colonIndex !== -1 && valueStart !== -1) {
                const firstValueChar = line[colonIndex + 1 + valueStart];
                if (firstValueChar === "{" || firstValueChar === "[") {
                    scanFrom = colonIndex + 1 + valueStart;
                }
            }
            if (scanFrom === 0)
                continue;
        }
        for (let i = scanFrom; i < line.length; i++) {
            const char = line[i];
            if (quote) {
                if (quote === '"' && char === "\\") {
                    i++;
                    continue;
                }
                if (char === quote) {
                    if (quote === "'" && line[i + 1] === "'") {
                        i++;
                        continue;
                    }
                    quote = null;
                }
                continue;
            }
            if (char === '"' || char === "'") {
                quote = char;
                continue;
            }
            if (char === "#" &&
                (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
                break;
            }
            if (char === "{" || char === "[") {
                flowDepth++;
            }
            else if ((char === "}" || char === "]") && flowDepth > 0) {
                flowDepth--;
            }
        }
    }
    return { metadata, body };
}
/**
 * Parse the `aliases` frontmatter field into an array of strings.
 * Supports inline YAML list: `aliases: [foo, bar]` or single value.
 */
export function parseFrontmatterAliases(rawAliases) {
    return parseFrontmatterList(rawAliases);
}
/**
 * Split the inside of an inline flow sequence (`[a, "b, c"]` without the
 * brackets) on top-level commas. A comma inside a quoted item is kept; a quote
 * only opens at the start of an item, so a bare apostrophe (`don't`) is literal.
 */
export function splitFlowSequenceItems(inner) {
    const items = [];
    let current = "";
    let quote = null;
    for (let i = 0; i < inner.length; i++) {
        const char = inner[i];
        if (quote) {
            current += char;
            if (quote === '"' && char === "\\" && i + 1 < inner.length) {
                current += inner[++i];
            }
            else if (quote === "'" && char === "'" && inner[i + 1] === "'") {
                current += inner[++i];
            }
            else if (char === quote) {
                quote = null;
            }
        }
        else if ((char === '"' || char === "'") && current.trim() === "") {
            quote = char;
            current += char;
        }
        else if (char === ",") {
            items.push(current);
            current = "";
        }
        else {
            current += char;
        }
    }
    items.push(current);
    return items;
}
/**
 * Parse a generic frontmatter list field into an array of strings.
 * Supports inline YAML list syntax: `[foo, bar]` or a single scalar value.
 */
export function parseFrontmatterList(rawValue) {
    if (!rawValue)
        return [];
    const trimmed = rawValue.trim();
    if (!trimmed)
        return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        const inner = trimmed.slice(1, -1).trim();
        if (!inner)
            return [];
        return splitFlowSequenceItems(inner)
            .map((item) => stripOptionalQuotes(item))
            .filter((item) => item.length > 0);
    }
    const singleValue = stripOptionalQuotes(trimmed);
    return singleValue ? [singleValue] : [];
}
