/**
 * Rules Parser
 *
 * Parses YAML frontmatter from rule files.
 * Supports multiple formats for compatibility.
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
import { stripLeadingUtf8Bom } from '../../utils/frontmatter.js';
/**
 * Parse YAML frontmatter from rule file content.
 * Supports:
 * - Single string: globs: "**\/*.py"
 * - Inline array: globs: ["**\/*.py", "src/**\/*.ts"]
 * - Multi-line array with dashes
 * - Comma-separated: globs: "**\/*.py, src/**\/*.ts"
 * - Claude Code 'paths' field (alias for globs)
 */
export function parseRuleFrontmatter(content) {
    const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
    // A UTF-8 BOM (Windows editors) would otherwise hide the opening `---`.
    const match = stripLeadingUtf8Bom(content).match(frontmatterRegex);
    if (!match) {
        return { metadata: {}, body: content };
    }
    const yamlContent = match[1];
    const body = match[2];
    try {
        const metadata = parseYamlContent(yamlContent);
        return { metadata, body };
    }
    catch {
        return { metadata: {}, body: content };
    }
}
/**
 * Parse YAML content without external library.
 */
function parseYamlContent(yamlContent) {
    // Split on CRLF or LF so a trailing "\r" from a Windows-authored rule file
    // never leaks into a line. The multi-line array matcher (/^\s+-\s*(.*)$/)
    // stops at "\r", which would otherwise collapse a "  - pattern" list to ''.
    const lines = yamlContent.split(/\r?\n/);
    const metadata = {};
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const colonIndex = line.indexOf(':');
        if (colonIndex === -1) {
            i++;
            continue;
        }
        const key = line.slice(0, colonIndex).trim();
        const rawValue = stripTrailingComment(line.slice(colonIndex + 1));
        if (key === 'description') {
            metadata.description = parseStringValue(rawValue);
        }
        else if (key === 'alwaysApply') {
            metadata.alwaysApply = rawValue === 'true';
        }
        else if (key === 'globs' || key === 'paths' || key === 'applyTo') {
            const { value, consumed } = parseArrayOrStringValue(rawValue, lines, i);
            // Merge paths into globs (Claude Code compatibility)
            metadata.globs = mergeGlobs(metadata.globs, value);
            i += consumed;
            continue;
        }
        else if (key === 'condition') {
            const { value, consumed, invalid } = parseConditionValue(rawValue, lines, i);
            metadata.condition = value;
            if (invalid)
                markInvalid(metadata, key);
            i += consumed;
            continue;
        }
        else if (key === 'tools') {
            const { value, consumed } = parseArrayOrStringValue(rawValue, lines, i);
            metadata.tools = Array.isArray(value) ? value : [value];
            i += consumed;
            continue;
        }
        else if (key === 'conditionFlags') {
            const flags = parseStringValue(rawValue);
            if (/^[ims]*$/.test(flags))
                metadata.conditionFlags = flags;
            else
                markInvalid(metadata, key);
        }
        else if (key === 'on') {
            const on = parseStringValue(rawValue);
            if (isOneOf(on, CONTENT_RULE_EVENTS))
                metadata.on = on;
            else
                markInvalid(metadata, key);
        }
        else if (key === 'action') {
            const action = parseStringValue(rawValue);
            if (isOneOf(action, CONTENT_RULE_ACTIONS))
                metadata.action = action;
            else
                markInvalid(metadata, key);
        }
        else if (key === 'repeat') {
            const repeat = parseStringValue(rawValue);
            if (isOneOf(repeat, CONTENT_RULE_REPEATS))
                metadata.repeat = repeat;
            else
                markInvalid(metadata, key);
        }
        else if ((key === 'when' || key.startsWith('classifier.')) && contentRuleWhenOn()) {
            // Read from the raw line: a quoted value may hold a ` #` that the trailing-comment strip would cut.
            parseWhenKey(metadata, key, line.slice(colonIndex + 1));
        }
        i++;
    }
    return metadata;
}
/** Call conditions and judges are read only with OMC_CONTENT_RULES_WHEN=1; without it their keys are ignored, as before. */
function contentRuleWhenOn() {
    return process.env.OMC_CONTENT_RULES_WHEN === '1';
}
const CLASSIFIER_NAME = /^[A-Za-z0-9_-]+$/;
/** Stores a `when` map or a `classifier.<name>` map. Any other value marks the key invalid, which skips the rule. */
function parseWhenKey(metadata, key, rawValue) {
    const value = parseFlowValue(rawValue);
    if (key === 'when') {
        if (isFlowMap(value))
            metadata.when = value;
        else
            markInvalid(metadata, key);
        return;
    }
    const name = key.slice('classifier.'.length);
    if (CLASSIFIER_NAME.test(name) && isFlowMap(value)) {
        metadata.classifier = { ...metadata.classifier, [name]: value };
    }
    else {
        markInvalid(metadata, key);
    }
}
function isFlowMap(value) {
    return value !== undefined && typeof value === 'object' && !Array.isArray(value);
}
/** Nesting of flow maps and lists a rule file may hold; a deeper value is not read (the key is absent), so a file cannot exhaust the stack. */
const FLOW_MAX_DEPTH = 8;
/**
 * One inline flow value at the start of `text`: a `{ key: value }` map, a `[ ... ]` list, a quoted string or a bare word.
 * Undefined unless nothing but spaces or a ` # comment` follows it.
 */
function parseFlowValue(text) {
    const cursor = { text, pos: 0, depth: 0 };
    const value = readFlow(cursor);
    if (value === undefined)
        return undefined;
    const rest = text.slice(cursor.pos).trim();
    return rest === '' || rest.startsWith('#') ? value : undefined;
}
function skipSpaces(cursor) {
    while (cursor.pos < cursor.text.length && /\s/.test(cursor.text[cursor.pos]))
        cursor.pos++;
}
function readFlow(cursor) {
    skipSpaces(cursor);
    const char = cursor.text[cursor.pos];
    if (char === '{' || char === '[') {
        if (cursor.depth >= FLOW_MAX_DEPTH)
            return undefined;
        cursor.depth++;
        try {
            return char === '{' ? readFlowMap(cursor) : readFlowList(cursor);
        }
        finally {
            cursor.depth--;
        }
    }
    if (char === '"' || char === "'")
        return readQuoted(cursor);
    return readBare(cursor, false);
}
function readFlowMap(cursor) {
    cursor.pos++;
    const map = {};
    skipSpaces(cursor);
    if (cursor.text[cursor.pos] === '}') {
        cursor.pos++;
        return map;
    }
    for (;;) {
        skipSpaces(cursor);
        const char = cursor.text[cursor.pos];
        const key = char === '"' || char === "'" ? readQuoted(cursor) : readBare(cursor, true);
        if (key === undefined)
            return undefined;
        skipSpaces(cursor);
        if (cursor.text[cursor.pos] !== ':')
            return undefined;
        cursor.pos++;
        const value = readFlow(cursor);
        if (value === undefined)
            return undefined;
        map[key] = value;
        skipSpaces(cursor);
        const separator = cursor.text[cursor.pos];
        cursor.pos++;
        if (separator === '}')
            return map;
        if (separator !== ',')
            return undefined;
    }
}
function readFlowList(cursor) {
    cursor.pos++;
    const items = [];
    skipSpaces(cursor);
    if (cursor.text[cursor.pos] === ']') {
        cursor.pos++;
        return items;
    }
    for (;;) {
        const item = readFlow(cursor);
        if (item === undefined)
            return undefined;
        items.push(item);
        skipSpaces(cursor);
        const separator = cursor.text[cursor.pos];
        cursor.pos++;
        if (separator === ']')
            return items;
        if (separator !== ',')
            return undefined;
    }
}
/** A double-quoted string unescapes only \\ and \"; any other backslash stays, so a regular expression keeps \s. */
function readQuoted(cursor) {
    const quote = cursor.text[cursor.pos];
    let value = '';
    for (let i = cursor.pos + 1; i < cursor.text.length; i++) {
        const char = cursor.text[i];
        if (quote === '"' && char === '\\' && i + 1 < cursor.text.length && /["\\]/.test(cursor.text[i + 1])) {
            value += cursor.text[++i];
        }
        else if (char === quote) {
            cursor.pos = i + 1;
            return value;
        }
        else {
            value += char;
        }
    }
    return undefined;
}
function readBare(cursor, isKey) {
    const { text } = cursor;
    let end = cursor.pos;
    while (end < text.length) {
        const char = text[end];
        if (char === ',' || char === '}' || char === ']' || char === '{' || char === '[' || (isKey && char === ':'))
            break;
        if (char === '#' && (end === cursor.pos || /\s/.test(text[end - 1])))
            break;
        end++;
    }
    const value = text.slice(cursor.pos, end).trim();
    cursor.pos = end;
    return value === '' ? undefined : value;
}
const CONTENT_RULE_EVENTS = ['tool-input', 'tool-output', 'final-text'];
const CONTENT_RULE_ACTIONS = ['deny', 'remind'];
const CONTENT_RULE_REPEATS = ['once', 'always'];
function isOneOf(value, allowed) {
    return allowed.includes(value);
}
function markInvalid(metadata, key) {
    metadata.invalidFields = [...(metadata.invalidFields ?? []), key];
}
/**
 * Value of a `condition` field. A list is written as `- pattern` lines under the key. A pattern is taken literally when it
 * is unquoted or single-quoted; a double-quoted pattern unescapes only \\ and \" (so `"rm\\s+-rf"` is `rm\s+-rf`).
 * A pattern is never split on commas, and a ` #` inside quotes stays part of it.
 * `invalid` is set for an unquoted value that is a YAML flow collection (`[...]`, `{...}`) or a block scalar indicator (`|`,
 * `>`): such a value is not a pattern, and the rule is skipped, so the author has to quote the pattern.
 */
function parseConditionValue(rawValue, lines, currentIndex) {
    if (rawValue) {
        const value = rawValue.trim();
        const quoted = value.startsWith('"') || value.startsWith("'");
        const invalid = !quoted && (/^[[{]/.test(value) || /^[|>][-+]?$/.test(value));
        return { value: parseConditionPattern(rawValue), consumed: 1, invalid };
    }
    const items = [];
    let consumed = 1;
    for (let j = currentIndex + 1; j < lines.length; j++) {
        const arrayMatch = lines[j].match(/^\s*-\s*(.*)$/);
        if (arrayMatch) {
            const pattern = parseConditionPattern(stripTrailingComment(arrayMatch[1]));
            if (pattern)
                items.push(pattern);
            consumed++;
        }
        else if (lines[j].trim() === '' || lines[j].trim().startsWith('#')) {
            // Skip empty and comment lines within the list
            consumed++;
        }
        else {
            break;
        }
    }
    return { value: items.length > 0 ? items : '', consumed, invalid: false };
}
function parseConditionPattern(rawValue) {
    const value = rawValue.trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        return value.slice(1, -1).replace(/\\([\\"])/g, '$1');
    }
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
        return value.slice(1, -1);
    }
    return value;
}
/**
 * Trim a YAML value and drop a trailing ` # comment`. A `#` only starts a
 * comment at the start of the value or after whitespace, and never inside quotes.
 */
function stripTrailingComment(value) {
    let quoteChar = '';
    let canStartQuote = true;
    const flowArrayOpenerIndex = value.search(/\S/);
    const isFlowArray = value[flowArrayOpenerIndex] === '[';
    for (let i = 0; i < value.length; i++) {
        const char = value[i];
        if (quoteChar) {
            if (char === '\\' && quoteChar === '"')
                i++;
            else if (quoteChar === "'" && char === "'" && value[i + 1] === "'")
                i++;
            else if (char === quoteChar) {
                quoteChar = '';
                canStartQuote = false;
            }
        }
        else if ((char === '"' || char === "'") && canStartQuote) {
            quoteChar = char;
        }
        else if (char === '#' && (i === 0 || /\s/.test(value[i - 1]))) {
            return value.slice(0, i).trim();
        }
        else if (isFlowArray && i === flowArrayOpenerIndex && char === '[') {
            canStartQuote = true;
        }
        else if (char === ',') {
            canStartQuote = true;
        }
        else if (!/\s/.test(char)) {
            canStartQuote = false;
        }
    }
    return value.trim();
}
/**
 * Parse a string value, removing surrounding quotes.
 */
function parseStringValue(value) {
    if (!value)
        return '';
    // Remove surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
        return value.slice(1, -1);
    }
    return value;
}
/**
 * Parse array or string value from YAML.
 * Returns the parsed value and number of lines consumed.
 */
function parseArrayOrStringValue(rawValue, lines, currentIndex) {
    // Case 1: Inline array ["a", "b", "c"]
    if (rawValue.startsWith('[')) {
        return { value: parseInlineArray(rawValue), consumed: 1 };
    }
    // Case 2: Multi-line array (value is empty, next lines start with "  - ")
    if (!rawValue || rawValue === '') {
        const arrayItems = [];
        let consumed = 1;
        for (let j = currentIndex + 1; j < lines.length; j++) {
            const nextLine = lines[j];
            // Check if this is an array item (starts with whitespace + dash)
            const arrayMatch = nextLine.match(/^\s*-\s*(.*)$/);
            if (arrayMatch) {
                const itemValue = parseStringValue(stripTrailingComment(arrayMatch[1]));
                if (itemValue) {
                    arrayItems.push(itemValue);
                }
                consumed++;
            }
            else if (nextLine.trim() === '' || nextLine.trim().startsWith('#')) {
                // Skip empty and comment lines within array
                consumed++;
            }
            else {
                // Not an array item, stop
                break;
            }
        }
        if (arrayItems.length > 0) {
            return { value: arrayItems, consumed };
        }
    }
    // Case 3: Comma-separated patterns in single string. A quote closed and followed by a comma starts a list of quoted
    // items ("a", "b" or "a", b): it is split first, so the outer quotes are not stripped from the whole value. A single
    // quoted string such as 'docs/what's-new.md, src/*.ts' has no quote followed by a comma and keeps the old handling.
    if (/^(["'])[\s\S]*?\1\s*,/.test(rawValue)) {
        const items = splitOutsideBraces(rawValue, true)
            .map((s) => parseStringValue(s.trim()))
            .filter((s) => s.length > 0);
        return { value: items, consumed: 1 };
    }
    const stringValue = parseStringValue(rawValue);
    if (stringValue.includes(',')) {
        const items = splitOutsideBraces(stringValue)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
        return { value: items, consumed: 1 };
    }
    // Case 4: Single string value
    return { value: stringValue, consumed: 1 };
}
/**
 * Split on commas that are not inside a `{...}` brace group, so a glob such as
 * `src/**\/*.{ts,tsx}` stays one pattern while `a/*.ts, b/*.ts` still splits.
 */
function splitOutsideBraces(value, respectQuotes = false) {
    const { openings, closings } = findBalancedBraceIndices(value, respectQuotes);
    const items = [];
    let current = '';
    let depth = 0;
    let quoteChar = '';
    // Inline-array quotes only start at item boundaries; apostrophes in plain globs are literal.
    let canStartQuote = true;
    for (let i = 0; i < value.length; i++) {
        const char = value[i];
        if (char === '\\' && i + 1 < value.length) {
            current += char + value[++i];
            if (!quoteChar)
                canStartQuote = false;
            continue;
        }
        if (respectQuotes && quoteChar) {
            current += char;
            if (char === quoteChar) {
                quoteChar = '';
                canStartQuote = false;
            }
            continue;
        }
        if (respectQuotes && canStartQuote && (char === '"' || char === "'")) {
            quoteChar = char;
            current += char;
            continue;
        }
        if (openings.has(i)) {
            depth++;
            canStartQuote = false;
        }
        else if (closings.has(i)) {
            depth--;
            canStartQuote = false;
        }
        if (char === ',' && depth === 0) {
            items.push(current);
            current = '';
            canStartQuote = true;
        }
        else {
            current += char;
            if (!/\s/.test(char))
                canStartQuote = false;
        }
    }
    items.push(current);
    return items;
}
/** Find only balanced, unescaped brace pairs, ignoring brace characters in quotes. */
function findBalancedBraceIndices(value, respectQuotes) {
    const openings = new Set();
    const closings = new Set();
    const stack = [];
    let quoteChar = '';
    let canStartQuote = true;
    for (let i = 0; i < value.length; i++) {
        const char = value[i];
        if (char === '\\' && i + 1 < value.length) {
            i++;
            if (!quoteChar)
                canStartQuote = false;
            continue;
        }
        if (respectQuotes && quoteChar) {
            if (char === quoteChar) {
                quoteChar = '';
                canStartQuote = false;
            }
            continue;
        }
        if (respectQuotes && canStartQuote && (char === '"' || char === "'")) {
            quoteChar = char;
        }
        else if (char === '{') {
            stack.push(i);
            canStartQuote = false;
        }
        else if (char === '}' && stack.length > 0) {
            openings.add(stack.pop());
            closings.add(i);
            canStartQuote = false;
        }
        else if (char === ',' && stack.length === 0) {
            canStartQuote = true;
        }
        else if (!/\s/.test(char)) {
            canStartQuote = false;
        }
    }
    return { openings, closings };
}
/**
 * Parse inline JSON-like array: ["a", "b", "c"]
 */
function parseInlineArray(value) {
    const endIdx = value.lastIndexOf(']');
    if (endIdx === -1)
        return [];
    const content = value.slice(1, endIdx).trim();
    if (!content)
        return [];
    return splitOutsideBraces(content, true)
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .map(parseStringValue);
}
/**
 * Merge two globs values (for combining paths and globs).
 */
function mergeGlobs(existing, newValue) {
    if (!existing)
        return newValue;
    const existingArray = Array.isArray(existing) ? existing : [existing];
    const newArray = Array.isArray(newValue) ? newValue : [newValue];
    return [...existingArray, ...newArray];
}
