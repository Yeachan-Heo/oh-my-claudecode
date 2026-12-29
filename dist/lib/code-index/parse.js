/**
 * Parsing for the code index: the definitions, identifier references and text windows of a batch of project files.
 * It keeps no state. The refresh runs it in the tool worker (task code-index-parse), or in this process when the worker
 * bundle is missing. A file with a symbol language gets its definitions from extractSymbols (src/lib/symbol-extract.ts);
 * any other text file is cut into windows of WINDOW_LINES lines. Markdown files also yield the names written in
 * backticks, which the graph reads as documented_in edges.
 */
import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { extname, join } from 'path';
import { EXT_TO_LANG } from '../../tools/ast-tools.js';
import { SYMBOL_LANGUAGES, extractSymbols } from '../symbol-extract.js';
export const WINDOW_LINES = 40;
const BINARY_PROBE_BYTES = 8000;
/**
 * Parses each file of the batch. A file that cannot be read or parsed is left out of the result, so one bad file does not
 * stop the others; it is tried again by the next refresh, because its stored state does not change.
 */
export async function parseFileBatch(root, paths) {
    const parsed = [];
    for (const path of paths) {
        try {
            parsed.push(await parseOne(root, path));
        }
        catch {
            // Left out, see above.
        }
    }
    return parsed;
}
async function parseOne(root, path) {
    const absolute = join(root, path);
    const stats = statSync(absolute);
    const bytes = readFileSync(absolute);
    const base = {
        path,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        mtimeMs: stats.mtimeMs,
        size: stats.size,
    };
    if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
        return { ...base, lang: null, binary: true, defs: [], refs: [], docRefs: [], windows: [] };
    }
    const content = bytes.toString('utf-8');
    const extension = extname(path).toLowerCase();
    const lang = EXT_TO_LANG[extension] ?? null;
    if (lang !== null && SYMBOL_LANGUAGES.includes(lang)) {
        const symbols = await extractSymbols(absolute, { source: content });
        if (symbols !== null) {
            return {
                ...base,
                lang,
                binary: false,
                defs: symbols.defs.map((def) => ({
                    name: def.name,
                    kind: def.kind,
                    line: def.line,
                    endLine: def.endLine,
                    signature: def.signature,
                    parent: def.parent ?? null,
                })),
                refs: symbols.refs.map((ref) => ({ name: ref.name, line: ref.line })),
                docRefs: [],
                windows: [],
            };
        }
    }
    return {
        ...base,
        lang: null,
        binary: false,
        defs: [],
        refs: [],
        docRefs: extension === '.md' ? backtickNames(content) : [],
        windows: windowsOf(content),
    };
}
/** The text in windows of WINDOW_LINES lines, blank windows left out. */
function windowsOf(content) {
    const lines = content.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '')
        lines.pop();
    const windows = [];
    for (let start = 0; start < lines.length; start += WINDOW_LINES) {
        const end = Math.min(start + WINDOW_LINES, lines.length);
        const text = lines.slice(start, end).join('\n');
        if (text.trim() === '')
            continue;
        windows.push({ startLine: start + 1, endLine: end, text });
    }
    return windows;
}
const BACKTICK_NAME = /`([A-Za-z_$][\w$]*)`/g;
function backtickNames(content) {
    const refs = [];
    content.split('\n').forEach((text, index) => {
        for (const match of text.matchAll(BACKTICK_NAME))
            refs.push({ name: match[1], line: index + 1 });
    });
    return refs;
}
