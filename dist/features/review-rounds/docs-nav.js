/**
 * The docs-nav profile: a change that only relabels, retitles or re-displays one navigation file (a `_meta.ts` whose
 * default export is a literal object) is reviewed by one reviewer instead of two axes. The file is never executed: a small
 * parser reads its literals, and any other syntax, shape or change is the full profile. The idea follows qwen-code's review
 * rounds (Apache-2.0); the rule is written for OMC.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
/** A change qualifies only with fewer changed lines (added plus removed) than this. */
export const NAV_MAX_CHANGED_LINES = 25;
export const DEFAULT_NAV_GLOBS = ['docs/**/_meta.ts'];
const DISPLAY_MODES = new Set(['hidden', 'normal']);
/** OMC_REVIEW_NAV_GLOBS: comma-separated globs; unset or empty means the default. */
export function navGlobsSetting() {
    const raw = process.env.OMC_REVIEW_NAV_GLOBS;
    if (raw === undefined)
        return DEFAULT_NAV_GLOBS;
    const globs = raw
        .split(',')
        .map((glob) => glob.trim())
        .filter((glob) => glob !== '');
    return globs.length > 0 ? globs : DEFAULT_NAV_GLOBS;
}
/** The profile of a single-file git diff. Any problem reading the file or the diff gives full. */
export function classifyNavDiff(diff, options) {
    try {
        return isNavOnlyChange(diff, options) ? 'docs-nav' : 'full';
    }
    catch {
        return 'full';
    }
}
const INDEX_LINE = /^index [0-9a-f]+\.\.[0-9a-f]+( \d+)?$/;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
function isNavOnlyChange(diff, options) {
    const lines = diff.split('\n');
    const starts = lines.flatMap((line, index) => (line.startsWith('diff --git ') ? [index] : []));
    if (starts.length !== 1)
        return false;
    let oldPath;
    let newPath;
    let index = starts[0] + 1;
    for (; index < lines.length && !lines[index].startsWith('@@'); index++) {
        const line = lines[index];
        if (line.startsWith('--- '))
            oldPath = sidePath(line.slice(4), 'a/');
        else if (line.startsWith('+++ '))
            newPath = sidePath(line.slice(4), 'b/');
        // A mode change, rename, copy, binary file, or new or deleted file is not a plain edit.
        else if (!INDEX_LINE.test(line))
            return false;
    }
    const path = newPath;
    if (oldPath === undefined || path === undefined || oldPath !== path)
        return false;
    if (!isSafeRelative(path) || !options.globs.some((glob) => globToRegExp(glob).test(path)))
        return false;
    const hunks = parseHunks(lines, index);
    if (hunks === undefined || hunks.length === 0)
        return false;
    const changed = hunks.reduce((count, hunk) => count + hunk.lines.filter((line) => line[0] === '+' || line[0] === '-').length, 0);
    if (changed >= NAV_MAX_CHANGED_LINES)
        return false;
    const file = join(options.cwd, path);
    if (!lstatSync(file).isFile())
        return false;
    const current = readFileSync(file, 'utf8');
    const previous = reconstructPrevious(current, hunks);
    if (previous === undefined)
        return false;
    return sameShape(parseNavModule(previous), parseNavModule(current), undefined, 0);
}
/** The path of one side of a diff header, or undefined for /dev/null. */
function sidePath(raw, prefix) {
    const path = raw.trim();
    return path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
}
function isSafeRelative(path) {
    return path !== '' && !path.startsWith('/') && !path.split('/').includes('..');
}
/** A glob with `**` for any number of directories, `*` for one name part, and `?` for one character. */
function globToRegExp(glob) {
    let source = '';
    for (let index = 0; index < glob.length; index++) {
        const char = glob[index];
        if (char === '*' && glob[index + 1] === '*' && glob[index + 2] === '/') {
            source += '(?:.*/)?';
            index += 2;
        }
        else if (char === '*' && glob[index + 1] === '*') {
            source += '.*';
            index += 1;
        }
        else if (char === '*') {
            source += '[^/]*';
        }
        else if (char === '?') {
            source += '[^/]';
        }
        else {
            source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        }
    }
    return new RegExp(`^${source}$`);
}
/** The hunks from start to the end of the diff, or undefined when a line is not a plain hunk line. */
function parseHunks(lines, start) {
    const hunks = [];
    let index = start;
    while (index < lines.length && lines[index] !== '') {
        const header = HUNK_HEADER.exec(lines[index]);
        if (header === null)
            return undefined;
        const oldCount = header[2] === undefined ? 1 : Number(header[2]);
        const newStart = Number(header[3]);
        const newCount = header[4] === undefined ? 1 : Number(header[4]);
        index++;
        const body = [];
        let oldSeen = 0;
        let newSeen = 0;
        while (index < lines.length && !lines[index].startsWith('@@')) {
            const line = lines[index];
            if (line === '' && index === lines.length - 1)
                break;
            const tag = line[0];
            if (tag === ' ') {
                oldSeen++;
                newSeen++;
            }
            else if (tag === '-') {
                oldSeen++;
            }
            else if (tag === '+') {
                newSeen++;
            }
            else {
                return undefined;
            }
            body.push(line);
            index++;
        }
        if (oldSeen !== oldCount || newSeen !== newCount)
            return undefined;
        hunks.push({ newStart, newCount, lines: body });
    }
    return hunks;
}
/** The file before the diff: the hunks replaced back, last first. Undefined when the current file does not match the diff. */
function reconstructPrevious(current, hunks) {
    const result = current.split('\n');
    for (const hunk of [...hunks].reverse()) {
        const next = [];
        const previous = [];
        for (const line of hunk.lines) {
            const text = line.slice(1);
            if (line[0] !== '-')
                next.push(text);
            if (line[0] !== '+')
                previous.push(text);
        }
        if (next.length !== hunk.newCount)
            return undefined;
        // A hunk that adds or removes at the very start has no line before it, so its start is counted from zero.
        const at = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
        const found = result.slice(at, at + next.length);
        if (found.length !== next.length || found.some((text, i) => text !== next[i]))
            return undefined;
        result.splice(at, next.length, ...previous);
    }
    return result.join('\n');
}
const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
const LITERAL = /-?\d+(?:\.\d+)?|true|false|null/y;
const unsupported = (cursor) => new Error(`unsupported syntax at offset ${cursor.pos}`);
function skipSpace(cursor) {
    while (cursor.pos < cursor.text.length && /\s/.test(cursor.text[cursor.pos]))
        cursor.pos++;
}
function readString(cursor) {
    const quote = cursor.text[cursor.pos];
    let end = cursor.pos + 1;
    while (end < cursor.text.length && cursor.text[end] !== quote) {
        if (cursor.text[end] === '\\' || cursor.text[end] === '\n' || cursor.text[end] === '\r')
            throw unsupported(cursor);
        end++;
    }
    if (end >= cursor.text.length)
        throw unsupported(cursor);
    const value = cursor.text.slice(cursor.pos + 1, end);
    cursor.pos = end + 1;
    return value;
}
function readKey(cursor) {
    const char = cursor.text[cursor.pos];
    if (char === "'" || char === '"')
        return readString(cursor);
    IDENTIFIER.lastIndex = cursor.pos;
    const match = IDENTIFIER.exec(cursor.text);
    if (match === null)
        throw unsupported(cursor);
    cursor.pos += match[0].length;
    return match[0];
}
function readObject(cursor) {
    cursor.pos++;
    const entries = [];
    skipSpace(cursor);
    while (cursor.text[cursor.pos] !== '}') {
        const key = readKey(cursor);
        skipSpace(cursor);
        if (cursor.text[cursor.pos] !== ':')
            throw unsupported(cursor);
        cursor.pos++;
        entries.push({ key, value: readValue(cursor) });
        skipSpace(cursor);
        if (cursor.text[cursor.pos] === ',') {
            cursor.pos++;
            skipSpace(cursor);
        }
        else if (cursor.text[cursor.pos] !== '}') {
            throw unsupported(cursor);
        }
    }
    cursor.pos++;
    return { kind: 'object', entries };
}
function readValue(cursor) {
    skipSpace(cursor);
    const char = cursor.text[cursor.pos];
    if (char === '{')
        return readObject(cursor);
    if (char === "'" || char === '"')
        return { kind: 'string', value: readString(cursor) };
    LITERAL.lastIndex = cursor.pos;
    const match = LITERAL.exec(cursor.text);
    if (match === null || /[\w$.]/.test(cursor.text.charAt(cursor.pos + match[0].length)))
        throw unsupported(cursor);
    cursor.pos += match[0].length;
    return { kind: 'literal', text: match[0] };
}
/** Parses `export default { ... }` made of object, string, number, boolean and null literals. Anything else throws. */
function parseNavModule(source) {
    const head = /^export default\b\s*/.exec(source);
    if (head === null)
        throw new Error('not a default export');
    const cursor = { text: source, pos: head[0].length };
    const root = readValue(cursor);
    skipSpace(cursor);
    if (cursor.text[cursor.pos] === ';') {
        cursor.pos++;
        skipSpace(cursor);
    }
    if (cursor.pos !== cursor.text.length || root.kind !== 'object')
        throw new Error('not a literal object');
    return root;
}
/**
 * The same shape: equal keys in equal order at every level, equal literals, and changed strings only where they are
 * labels: a title at any depth, a top-level entry, or a display mode that is hidden or normal.
 */
function sameShape(before, after, key, depth) {
    if (before.kind === 'literal')
        return after.kind === 'literal' && before.text === after.text;
    if (before.kind === 'string') {
        if (after.kind !== 'string')
            return false;
        if (before.value === after.value)
            return true;
        if (key === 'display')
            return DISPLAY_MODES.has(before.value) && DISPLAY_MODES.has(after.value);
        return key === 'title' || depth === 1;
    }
    if (after.kind !== 'object' || before.entries.length !== after.entries.length)
        return false;
    const afterEntries = after.entries;
    return before.entries.every((entry, index) => {
        const other = afterEntries[index];
        return entry.key === other.key && sameShape(entry.value, other.value, entry.key, depth + 1);
    });
}
