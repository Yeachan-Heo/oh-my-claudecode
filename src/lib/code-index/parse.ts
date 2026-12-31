/**
 * Parsing for the code index: the definitions, identifier references and text windows of a batch of project files.
 * It keeps no state. The refresh runs it in a child process of the tool worker bundle (task code-index-parse), or in this
 * process when the bundle is missing. A file with a symbol language gets its definitions from extractSymbols (src/lib/symbol-extract.ts);
 * any other text file is cut into windows of WINDOW_LINES lines. Markdown files also yield the names written in
 * backticks, which the graph reads as documented_in edges.
 */

import { createHash } from 'crypto';
import { readFileSync, statSync, writeFileSync } from 'fs';
import { extname, join } from 'path';
import { EXT_TO_LANG } from '../../tools/ast-tools.js';
import { SYMBOL_LANGUAGES, extractSymbols, type SymbolKind } from '../symbol-extract.js';

export const WINDOW_LINES = 40;
/**
 * Version of what parseFile stores: the definitions, their names and signatures, the references, the Markdown names and the
 * windows. The index keeps the version that wrote its rows and is emptied when it differs, so the files that an older parser
 * stored, or skipped, are parsed again. Bump it whenever any of those change. Keep it below 1000: the store combines it with
 * its schema version.
 */
export const PARSER_VERSION = 2;
const BINARY_PROBE_BYTES = 8000;

export interface ParsedDef {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine: number;
  signature: string;
  parent: string | null;
}

export interface ParsedRef {
  name: string;
  line: number;
}

export interface ParsedWindow {
  startLine: number;
  endLine: number;
  text: string;
}

export interface ParsedFile {
  path: string;
  /** SHA-256 of the file bytes: the key that tells an unchanged file from a changed one. */
  sha256: string;
  mtimeMs: number;
  size: number;
  binary: boolean;
  defs: ParsedDef[];
  refs: ParsedRef[];
  docRefs: ParsedRef[];
  windows: ParsedWindow[];
}

/**
 * Parses each file of the batch. A file that cannot be read or parsed is left out of the result, so one bad file does not
 * stop the others; it is tried again by the next refresh, because its stored state does not change.
 */
export async function parseFileBatch(root: string, paths: string[]): Promise<ParsedFile[]> {
  const parsed: ParsedFile[] = [];
  for (const path of paths) {
    try {
      parsed.push(await parseFile(root, path));
    } catch {
      // Left out, see above.
    }
  }
  return parsed;
}

/** Fixed fragments that the probe parses, one per symbol language. */
const PROBE_FRAGMENTS: Record<string, string> = {
  javascript: 'export function probe(a) {\n  return a + 1;\n}\n',
  typescript: 'export function probe(a: number): number {\n  return a + 1;\n}\n',
  tsx: 'export function probe(a: number): number {\n  return a + 1;\n}\n',
  python: 'def probe(a):\n    return a + 1\n',
  go: 'package probe\n\nfunc Probe(a int) int {\n\treturn a + 1\n}\n',
  rust: 'pub fn probe(a: i32) -> i32 {\n    a + 1\n}\n',
};
const PROBE_TEXT = 'probe text\n';

/**
 * Parses a fixed fragment as a file with the extension, written into dir (the caller makes and removes dir). The parse child
 * runs it before a file of that extension is skipped: a child that cannot parse this kind of file at all fails the refresh,
 * and only a file that stops the child is skipped. The error of a failed parse is thrown.
 */
export async function probeFile(dir: string, extension: string): Promise<void> {
  const lang = EXT_TO_LANG[extension] ?? null;
  const fragment = lang !== null && PROBE_FRAGMENTS[lang] !== undefined ? PROBE_FRAGMENTS[lang] : PROBE_TEXT;
  const name = `probe${extension}`;
  writeFileSync(join(dir, name), fragment);
  await parseFile(dir, name);
}

/**
 * Parses one file. Unlike parseFileBatch, an error is thrown, not left out: the probe needs the error.
 */
export async function parseFile(root: string, path: string): Promise<ParsedFile> {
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
    return { ...base, binary: true, defs: [], refs: [], docRefs: [], windows: [] };
  }

  const content = bytes.toString('utf-8');
  const extension = extname(path).toLowerCase();
  const lang = EXT_TO_LANG[extension] ?? null;
  if (lang !== null && SYMBOL_LANGUAGES.includes(lang)) {
    const symbols = await extractSymbols(absolute, { source: content });
    if (symbols !== null) {
      return {
        ...base,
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
    binary: false,
    defs: [],
    refs: [],
    docRefs: extension === '.md' ? backtickNames(content) : [],
    windows: windowsOf(content),
  };
}

/** The text in windows of WINDOW_LINES lines, blank windows left out. */
function windowsOf(content: string): ParsedWindow[] {
  const lines = content.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const windows: ParsedWindow[] = [];
  for (let start = 0; start < lines.length; start += WINDOW_LINES) {
    const end = Math.min(start + WINDOW_LINES, lines.length);
    const text = lines.slice(start, end).join('\n');
    if (text.trim() === '') continue;
    windows.push({ startLine: start + 1, endLine: end, text });
  }
  return windows;
}

const BACKTICK_NAME = /`([A-Za-z_$][\w$]*)`/g;

function backtickNames(content: string): ParsedRef[] {
  const refs: ParsedRef[] = [];
  content.split('\n').forEach((text, index) => {
    for (const match of text.matchAll(BACKTICK_NAME)) refs.push({ name: match[1], line: index + 1 });
  });
  return refs;
}
