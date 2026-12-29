/**
 * Names the function, method or class that holds each line of a source file, read with ast-grep
 * (@ast-grep/napi, already a dependency). The grep context hook uses it to say where a hit sits.
 * Each line gets its innermost symbol only. Files above MAX_FILE_BYTES and languages without a rule
 * are skipped with a reason; ast-grep that does not load is reported as unavailable.
 */
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname } from 'node:path';
import { addGlobalNodeModulesToPath, globalSearchNote } from '../../../scripts/lib/global-node-modules.mjs';
export const MAX_FILE_BYTES = 512 * 1024;
export const AST_GREP_INSTALL_COMMAND = 'npm install -g @ast-grep/napi@0.31';
const JS_RULE = {
    functions: ['function_declaration', 'generator_function_declaration', 'method_definition'],
    classes: ['class_declaration'],
    boundFunctions: ['arrow_function', 'function_expression'],
};
const LANGUAGE_BY_EXTENSION = {
    '.js': { lang: 'JavaScript', ...JS_RULE },
    '.mjs': { lang: 'JavaScript', ...JS_RULE },
    '.cjs': { lang: 'JavaScript', ...JS_RULE },
    '.jsx': { lang: 'JavaScript', ...JS_RULE },
    '.ts': { lang: 'TypeScript', ...JS_RULE },
    '.mts': { lang: 'TypeScript', ...JS_RULE },
    '.cts': { lang: 'TypeScript', ...JS_RULE },
    '.tsx': { lang: 'Tsx', ...JS_RULE },
    '.py': {
        lang: 'Python',
        functions: ['function_definition'],
        classes: ['class_definition'],
        boundFunctions: [],
    },
    '.go': {
        lang: 'Go',
        functions: ['function_declaration', 'method_declaration'],
        classes: [],
        boundFunctions: [],
    },
    '.rs': { lang: 'Rust', functions: ['function_item'], classes: [], boundFunctions: [] },
    '.java': {
        lang: 'Java',
        functions: ['method_declaration', 'constructor_declaration'],
        classes: ['class_declaration'],
        boundFunctions: [],
    },
};
let astGrep = null;
let astGrepError = null;
let astGrepNotInstalled = false;
let astGrepSearched = '';
// The message of a require when the package itself is absent. A missing platform binary names `@ast-grep/napi-<platform>` instead.
const PACKAGE_ABSENT = "Cannot find module '@ast-grep/napi'";
function loadAstGrep(npmTimeoutMs) {
    if (astGrep)
        return astGrep;
    if (astGrepError !== null)
        return null;
    try {
        // The global node_modules joins NODE_PATH first, as the MCP server bundle does; npm runs only when no global root holds it.
        addGlobalNodeModulesToPath({ timeoutMs: npmTimeoutMs });
        // CommonJS resolution, as src/tools/ast-tools.ts does: it honours NODE_PATH in the bundled context.
        const require = createRequire(import.meta.url);
        astGrep = require('@ast-grep/napi');
        return astGrep;
    }
    catch (error) {
        astGrepError = error instanceof Error ? error.message : String(error);
        astGrepNotInstalled =
            error?.code === 'MODULE_NOT_FOUND' && astGrepError.startsWith(PACKAGE_ABSENT);
        astGrepSearched = astGrepNotInstalled ? globalSearchNote() : '';
        return null;
    }
}
/**
 * Whether ast-grep loads in this process, and the load error when it does not. npmTimeoutMs bounds the npm root -g lookup of the first
 * load in this process (the hook keeps its 1 s default).
 */
export function astGrepStatus(options = {}) {
    return loadAstGrep(options.npmTimeoutMs)
        ? { available: true }
        : {
            available: false,
            reason: astGrepError ?? 'unknown load error',
            notInstalled: astGrepNotInstalled,
            searched: astGrepSearched,
        };
}
// Wrappers that leave a function the value of its variable: `(() => {})`, `fn as T`, `fn satisfies T`, `fn!`.
const VALUE_WRAPPERS = new Set(['as_expression', 'satisfies_expression', 'parenthesized_expression', 'non_null_expression']);
function nameOf(node, boundFunction) {
    const named = node.field('name');
    if (named)
        return named.text();
    if (!boundFunction)
        return null;
    let declarator = node.parent();
    while (declarator && VALUE_WRAPPERS.has(declarator.kind()))
        declarator = declarator.parent();
    if (declarator?.kind() !== 'variable_declarator')
        return null;
    return declarator.field('name')?.text() ?? null;
}
function candidatesOf(root, rule) {
    const declared = [
        ...rule.functions.map((kind) => ({ kind, symbolKind: 'function', boundFunction: false })),
        ...rule.classes.map((kind) => ({ kind, symbolKind: 'class', boundFunction: false })),
        ...rule.boundFunctions.map((kind) => ({ kind, symbolKind: 'function', boundFunction: true })),
    ];
    const candidates = [];
    for (const { kind, symbolKind, boundFunction } of declared) {
        for (const node of root.findAll({ rule: { kind } })) {
            const name = nameOf(node, boundFunction);
            if (name === null)
                continue;
            const range = node.range();
            candidates.push({
                name,
                kind: symbolKind,
                startLine: range.start.line + 1,
                endLine: range.end.line + 1,
                startIndex: range.start.index,
                endIndex: range.end.index,
            });
        }
    }
    return candidates;
}
/** The innermost candidate that holds the line: the one that starts last, and among equal starts the shortest. */
function innermost(candidates, line) {
    let best = null;
    for (const candidate of candidates) {
        if (candidate.startLine > line || candidate.endLine < line)
            continue;
        if (best === null ||
            candidate.startIndex > best.startIndex ||
            (candidate.startIndex === best.startIndex && candidate.endIndex < best.endIndex)) {
            best = candidate;
        }
    }
    return best;
}
function toSymbol(candidate) {
    return { name: candidate.name, kind: candidate.kind, startLine: candidate.startLine, endLine: candidate.endLine };
}
/** The syntax tree of `file` with its language rule; the size limit and the load rule apply to every reader of the tree. */
function parseFile(file) {
    const rule = LANGUAGE_BY_EXTENSION[extname(file).toLowerCase()];
    if (!rule)
        return { status: 'skipped', reason: 'unsupported' };
    let size;
    try {
        size = statSync(file).size;
    }
    catch (error) {
        return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
    }
    if (size > MAX_FILE_BYTES)
        return { status: 'skipped', reason: 'size' };
    const mod = loadAstGrep();
    if (!mod)
        return { status: 'unavailable', reason: astGrepError ?? 'unknown load error' };
    try {
        const source = readFileSync(file, 'utf8');
        return { status: 'parsed', rule, root: mod.parse(mod.Lang[rule.lang], source).root() };
    }
    catch (error) {
        return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
    }
}
/**
 * The innermost symbol of each requested line (1-based) of `file`, read as one parse. Synchronous, so a
 * caller with a time budget counts the parse of a file of up to MAX_FILE_BYTES in full.
 */
export function enclosingSymbols(file, lines) {
    const parsed = parseFile(file);
    if (parsed.status !== 'parsed')
        return parsed;
    try {
        const candidates = candidatesOf(parsed.root, parsed.rule);
        const symbols = new Map();
        for (const line of lines) {
            const hit = innermost(candidates, line);
            symbols.set(line, hit ? toSymbol(hit) : null);
        }
        return { status: 'ok', symbols };
    }
    catch (error) {
        return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
    }
}
/**
 * The parse errors under `root`, in document order: the ERROR nodes, and the MISSING tokens the parser inserts while it
 * recovers, which are nodes of zero width. The tree is walked and kinds are compared by name, because a kind rule did not
 * match ERROR nodes here. The root is never a missing token: an empty file is a zero-width root and parses cleanly.
 */
function errorNodesOf(root) {
    const found = [];
    const stack = [root];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
        const range = node.range();
        const missing = node.parent() !== null && range.start.index === range.end.index;
        if (node.kind() === 'ERROR' || missing)
            found.push(node);
        stack.push(...node.children());
    }
    return found.sort((a, b) => a.range().start.index - b.range().start.index);
}
/**
 * The ERROR nodes of `file`, read as one parse with the same language table, size limit and load rule as
 * enclosingSymbols. A file that parses cleanly gives an empty list.
 */
export function syntaxErrorLines(file) {
    const parsed = parseFile(file);
    if (parsed.status !== 'parsed')
        return parsed;
    try {
        const errors = errorNodesOf(parsed.root).map((node) => {
            const start = node.range().start;
            return { line: start.line + 1, column: start.column };
        });
        return { status: 'ok', errors };
    }
    catch (error) {
        return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
    }
}
