/**
 * Reads the answer of a web chat and applies it to the repository.
 *
 * Two forms, both introduced by a line that holds only the path (relative to the
 * repository root), directly above the block:
 *   - whole file: a fenced block with the complete new content;
 *   - edit: sections `<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE`, inside a fence or bare.
 *
 * All blocks are read and checked before any file is written. A SEARCH text must occur
 * exactly once in the file at the moment its section applies. Paths are checked here,
 * always, not only under OMC_RESTRICT_TOOL_PATHS.
 */

import { closeSync, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicReplaceUserFileSync, atomicWriteFileSync, type UserFileSnapshot } from '../../lib/atomic-write.js';
import { safeRealpath } from '../../lib/safe-realpath.js';
import { type AdvisorInputLib, loadAdvisorInput } from './advisor-input.js';
import { WEBCHAT_HEADER } from './pack.js';
import { UNSAFE_PATH_CHARS, WebchatError } from './types.js';

const FENCE = /^(`{3,})/;
/** The text the package shows in place of a secret (maskSecrets in scripts/provider/lib/advisor-input.cjs). */
const MASK = '[REDACTED]';
// A path line may hold valid file-name characters (spaces, route brackets and parentheses, non-ASCII); control characters,
// the Windows-invalid characters and the path separator of another platform are not part of a path line here.
const PATH_LINE = /^[^\u0000-\u001f\u007f:"<>|?*\\]+$/;
const BOM = '\uFEFF';
const SEARCH_MARKER = '<<<<<<< SEARCH';
const DIVIDER = '=======';
const REPLACE_MARKER = '>>>>>>> REPLACE';
const HEADER_FIRST_LINE = WEBCHAT_HEADER.split('\n')[0];
// A heading, a list item or a quote is prose, never a path.
const MARKDOWN_PREFIX = /^(?:#|>|[-+*]\s|\d+[.)]\s)/;
// The prefix that a heading, a list item or a quote puts in front of a path line; emphasis marks may stand between the marker and its space (`**1.** a.ts`).
const MARKDOWN_LEAD = /^(?:#+|>|[-+*]|\d+[.)])[`*]*\s+/;
// A name with a space that ends in a file extension and has a directory in it (`docs/My Notes.md`, `Updated src/a.ts`). A URL is prose.
const SPACED_PATH = /(?:^|\s)[^\s]*\/[^\n]*\.[A-Za-z][A-Za-z0-9]{0,9}$/;
// A Windows 8.3 short name (GIT~1, PROGRA~1.TXT). The native realpath expands one that exists; one that does not cannot be checked.
const SHORT_NAME = /~\d+(?:\.[^.]*)?$/;
// Windows resolves with the native realpath, which expands 8.3 short names; the JS realpath keeps them.
const NATIVE_REALPATH = process.platform === 'win32';

export interface WebchatEdit {
  search: string;
  replace: string;
}

export type WebchatBlock =
  | { kind: 'file'; path: string; content: string }
  | { kind: 'edit'; path: string; edits: WebchatEdit[] };

export interface WebchatChange {
  path: string;
  action: 'create' | 'overwrite' | 'edit';
}

/** A fenced block that parseWebchatAnswer passed over because the line above its fence is not a path. */
export interface SkippedBlock {
  /** The 1-based line of the opening fence. */
  line: number;
  /** The line above the fence, masked, without control characters and cut to 80 characters; null when the fence is the first line. */
  above: string | null;
}

const ABOVE_LIMIT = 80;

/** True when root holds a regular file at candidate. */
function isExistingFile(candidate: string, root: string | undefined): boolean {
  if (root === undefined) return false;
  try {
    return statSync(join(root, candidate)).isFile();
  } catch {
    return false;
  }
}

/**
 * A path needs a directory part, an extension or a leading dot (a heading such as `Usage` is not one; a line that ends with a period, such as
 * `Example.` or `...`, is prose). A bare name such as `Makefile` is a path only when that file exists in the repository.
 */
function isPathCandidate(candidate: string, root: string | undefined): boolean {
  if (!PATH_LINE.test(candidate) || UNSAFE_PATH_CHARS.test(candidate) || candidate.endsWith('.')) return false;
  if (MARKDOWN_PREFIX.test(candidate)) return false;
  // A sentence or a heading with spaces (`Usage (macOS/Linux)`, `Updated src/a.ts`) is a path only when that file already exists.
  if (/\s/.test(candidate)) return isExistingFile(candidate, root);
  if (candidate.includes('/')) return true;
  if (/\.[A-Za-z0-9_-]+$/.test(candidate) || /^\.[A-Za-z0-9_-]/.test(candidate)) return true;
  if (root === undefined) return false;
  try {
    return statSync(join(root, candidate)).isFile();
  } catch {
    return false;
  }
}

/**
 * The name a line carries once the decoration around a path is removed: a markdown prefix, emphasis marks, a trailing colon, comma or
 * semicolon and a note in parentheses (`### src/b.ts (new file)`, `**src/b.ts** (updated)`, `src/b.ts (new):`).
 */
function pathName(line: string): string {
  let name = line.trim();
  for (;;) {
    const next = name
      .replace(/[`*:,;\s]+$/, '')
      .replace(/^[`*]+/, '')
      .replace(MARKDOWN_LEAD, '')
      .replace(/\s*\([^()]*\)$/, '')
      .trim();
    if (next === name) return name;
    name = next;
  }
}

/**
 * The path on the line directly above index, or null when that line is not a bare path. A line whose name is a path once its decoration (a heading,
 * a list marker, a quote, a note in parentheses, a trailing colon or emphasis) is removed refuses the answer: that path cannot be taken. Any other
 * line, such as a label (`File: a.ts`), a sentence around a name or an unknown name with a space, returns null; the caller lists the block as skipped.
 */
function pathAbove(lines: string[], index: number, root: string | undefined): string | null {
  if (index === 0) return null;
  const raw = lines[index - 1].trim();
  const line = raw.replace(/^[`*]+|[`*]+$/g, '');
  if (isPathCandidate(line, root)) return line;
  const named = pathName(raw);
  if (!UNSAFE_PATH_CHARS.test(named) && !named.includes('://') && (isPathCandidate(named, root) || SPACED_PATH.test(named))) {
    throw new WebchatError(
      `line ${index} ("${raw}") reads as a file path but is not a bare path line, so the answer is refused: put only the path on the line above the fence (no heading, list marker, note, colon or sentence) and ask again`,
    );
  }
  return null;
}

function joinSection(lines: string[]): string {
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/** Index of the first line from `from` equal to marker. A SEARCH line before it means the section is not closed: -1. */
function findMarker(lines: string[], from: number, marker: string): number {
  for (let j = from; j < lines.length; j++) {
    const trimmed = lines[j].trim();
    if (trimmed === marker) return j;
    if (trimmed === SEARCH_MARKER) return -1;
  }
  return -1;
}

function parseSection(lines: string[], start: number): { edit: WebchatEdit; next: number } {
  const divider = findMarker(lines, start + 1, DIVIDER);
  if (divider < 0) throw new WebchatError(`line ${start + 1}: the SEARCH section has no ${DIVIDER} line`);
  const end = findMarker(lines, divider + 1, REPLACE_MARKER);
  if (end < 0) throw new WebchatError(`line ${start + 1}: the SEARCH section is not closed by ${REPLACE_MARKER}`);
  if (lines.slice(start + 1, end).filter((line) => line.trim() === DIVIDER).length > 1) {
    throw new WebchatError(`line ${start + 1}: more than one ${DIVIDER} line between SEARCH and REPLACE; the section is ambiguous`);
  }
  const search = joinSection(lines.slice(start + 1, divider));
  if (search === '') throw new WebchatError(`line ${start + 1}: the SEARCH text is empty`);
  return { edit: { search, replace: joinSection(lines.slice(divider + 1, end)) }, next: end + 1 };
}

/** Sections from `start` on; blank lines are skipped; stops at the first line that is not a section. */
function parseSections(lines: string[], start: number): { edits: WebchatEdit[]; next: number } {
  const edits: WebchatEdit[] = [];
  let i = start;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed === '') {
      i++;
    } else if (trimmed === SEARCH_MARKER) {
      const parsed = parseSection(lines, i);
      edits.push(parsed.edit);
      i = parsed.next;
    } else {
      break;
    }
  }
  return { edits, next: i };
}

/**
 * The line that closes a fence opened with `ticks`: bare backticks, at least as many as the opening. A longer outer fence therefore holds
 * the shorter fences of its content (the header of the package asks the chat for one).
 */
function closingFence(lines: string[], from: number, ticks: string, openedAt: number): number {
  for (let j = from; j < lines.length; j++) {
    const trimmed = lines[j].trim();
    if (trimmed.length >= ticks.length && /^`+$/.test(trimmed)) return j;
  }
  throw new WebchatError(`the fenced block opened at line ${openedAt} is not closed (the answer may be cut off)`);
}

/** True when a fence opened in the body is never closed inside it: the outer fence closed at the inner one, so the body is cut. */
function unbalancedFence(body: string[]): boolean {
  let openTicks = 0;
  for (const line of body) {
    const fence = /^(`{3,})(.*)$/.exec(line.trim());
    if (!fence) continue;
    if (openTicks === 0) openTicks = fence[1].length;
    else if (fence[2].trim() === '' && fence[1].length >= openTicks) openTicks = 0;
  }
  return openTicks !== 0;
}

/**
 * A whole-file block closed at a bare fence line that holds a fence of its own: the lines after the close, up to the next fence, belong to
 * the file's text rather than to the answer. The next fence starts a block only when it is bare and at least as long as the opener (a shorter
 * one or one with a language is prose), and its path line sits directly under a blank line that comes after the close. Otherwise the block is
 * ambiguous and is refused. A Markdown file closed by a three-backtick fence is refused whenever a bare fence follows: the file needs four.
 */
function refuseAmbiguousClose(lines: string[], close: number, ticks: number, path: string, root: string | undefined): void {
  // Blank lines do not end the scan: the file's text can hold them before its next fence.
  for (let j = close + 1; j < lines.length; j++) {
    const trimmed = lines[j].trim();
    if (!FENCE.test(trimmed)) continue;
    if (!/^`+$/.test(trimmed) || trimmed.length < ticks) return;
    if (ticks === 3 && /\.mdx?$/i.test(path)) {
      throw new WebchatError(
        `line ${close + 1}: the block for ${path} is ambiguous: the bare code fence at line ${j + 1} follows a three-backtick close; open the Markdown file with a four-backtick fence and ask again (the file may hold fences of its own)`,
      );
    }
    // The path line of the next block must sit directly under a blank line that comes after the close: text that runs straight into the
    // path line belongs to the file.
    const blankAbove = j - 2 > close && lines[j - 2].trim() === '';
    if (!blankAbove || pathAbove(lines, j, root) === null) {
      throw new WebchatError(
        `line ${close + 1}: the block for ${path} is ambiguous: the bare code fence at line ${j + 1} would start another block, but the line above it is not a path line set off by a blank line after the close (use a longer outer fence for a file that holds fences, or leave a blank line above the next path line)`,
      );
    }
    return;
  }
}

function blockFromBody(path: string, body: string[], openedAt: number): WebchatBlock {
  if (!body.some((line) => line.trim() === SEARCH_MARKER)) {
    if (unbalancedFence(body)) {
      throw new WebchatError(`line ${openedAt}: the whole-file block for ${path} has an unclosed code fence inside it (use a longer outer fence)`);
    }
    return { kind: 'file', path, content: joinSection(body) };
  }
  const { edits, next } = parseSections(body, 0);
  const stray = body.slice(next).findIndex((line) => line.trim() !== '');
  if (stray >= 0) {
    throw new WebchatError(`line ${openedAt + next + stray + 1}: text outside a SEARCH/REPLACE section`);
  }
  return { kind: 'edit', path, edits };
}

/**
 * Reads every block of an answer. A fenced block with no path line above it is prose:
 * it is not a block, and it is listed in `skipped`. A block that cannot be read (a fence never closed, a broken section)
 * is a WebchatError, so a cut-off answer changes nothing. `root` lets a bare file name
 * (such as Makefile) count as a path when that file exists.
 */
export function parseWebchatAnswer(text: string, options: { root?: string } = {}): { blocks: WebchatBlock[]; skipped: SkippedBlock[] } {
  const { root } = options;
  const skipped: SkippedBlock[] = [];
  if (text.trimStart().startsWith(HEADER_FIRST_LINE)) {
    throw new WebchatError('the text is the context package itself, not an answer');
  }
  const lines = text.split(/\r?\n/);
  const blocks: WebchatBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const fence = FENCE.exec(trimmed);
    if (fence) {
      const close = closingFence(lines, i + 1, fence[1], i + 1);
      const body = lines.slice(i + 1, close);
      const path = pathAbove(lines, i, root);
      if (path !== null) {
        const block = blockFromBody(path, body, i + 1);
        if (block.kind === 'file') refuseAmbiguousClose(lines, close, fence[1].length, path, root);
        blocks.push(block);
      } else if (body.some((line) => line.trim() === SEARCH_MARKER)) {
        throw new WebchatError(`line ${i + 1}: SEARCH/REPLACE sections without a path line above the fence`);
      } else {
        skipped.push(skippedBlock(lines, i));
      }
      i = close;
    } else if (trimmed === SEARCH_MARKER) {
      const path = pathAbove(lines, i, root);
      if (path === null) throw new WebchatError(`line ${i + 1}: SEARCH/REPLACE section without a path line above it`);
      const parsed = parseSections(lines, i);
      blocks.push({ kind: 'edit', path, edits: parsed.edits });
      i = parsed.next - 1;
    }
  }
  return { blocks, skipped };
}

/** The blocks of an answer, without the skipped list; see parseWebchatAnswer. */
export function parseWebchatBlocks(text: string, options: { root?: string } = {}): WebchatBlock[] {
  return parseWebchatAnswer(text, options).blocks;
}

/** The warning that names a skipped block: its line and the line above it. */
export function skippedMessage(skip: SkippedBlock): string {
  return skip.above === null
    ? `line ${skip.line}: block skipped, there is no line above the fence to name a path`
    : `line ${skip.line}: block skipped, the line above is not a path: "${skip.above}"`;
}

/** The skipped block of the fence at index: the line above it is masked as the package masks secrets, then stripped of control characters and cut. */
function skippedBlock(lines: string[], index: number): SkippedBlock {
  if (index === 0) return { line: 1, above: null };
  const masked = loadAdvisorInput()
    .maskSecrets(lines[index - 1])
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim();
  const chars = Array.from(masked);
  return { line: index + 1, above: chars.length > ABOVE_LIMIT ? `${chars.slice(0, ABOVE_LIMIT).join('')}...` : masked };
}

function refuse(path: string, reason: string): WebchatError {
  return new WebchatError(`path ${path} refused: ${reason}`);
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * The absolute target of a path, or a refusal. Checked lexically, then component by
 * component (no symbolic link on the way), then by realpath of the nearest existing parent.
 */
function checkedTarget(root: string, realRoot: string, path: string): string {
  if (isAbsolute(path)) throw refuse(path, 'absolute paths are not allowed');
  const absolute = resolve(root, path);
  const rel = relative(root, absolute);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw refuse(path, 'it is outside the repository');
  }
  const parts = rel.split(sep);
  // The same name rules as the copy path (verifyPath): protected components, key files and credential patterns.
  const refusal = loadAdvisorInput().writeRefusal(path, parts.join('/'));
  if (refusal !== null) throw refuse(path, refusal);
  let current = root;
  let missing = false;
  for (const part of parts) {
    current = join(current, part);
    const stats = missing ? null : lstatOrNull(current);
    if (stats === null) {
      // Below the first missing name there is nothing to expand, so a short name that does not exist cannot be checked.
      missing = true;
      if (SHORT_NAME.test(part)) throw refuse(path, 'a Windows short name (8.3) that does not exist cannot be checked');
      continue;
    }
    if (stats.isSymbolicLink()) throw refuse(path, 'symbolic links are not followed');
  }
  // The native realpath expands the 8.3 short names of an existing path (GIT~1 is .git on Windows); the JS one keeps them.
  const realRel = relative(realRoot, safeRealpath(absolute, { strict: true, native: NATIVE_REALPATH }));
  if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw refuse(path, 'it resolves outside the repository');
  }
  // The name rules once more, on the path the file really has: a name that differs from its lexical form is checked as well.
  const realRefusal = loadAdvisorInput().writeRefusal(realRel, realRel.split(sep).join('/'));
  if (realRefusal !== null) throw refuse(path, realRefusal);
  return absolute;
}

interface CurrentFile {
  exists: boolean;
  snapshot: UserFileSnapshot | null;
  content: string | null;
  /** The permission bits of the file as it is now; null for a file that does not exist. */
  mode: number | null;
}

function readCurrent(target: string, path: string): CurrentFile {
  let fd: number;
  try {
    fd = openSync(target, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, snapshot: null, content: null, mode: null };
    throw new WebchatError(`${path}: ${(error as Error).message}`);
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile()) throw new WebchatError(`${path} is not a regular file`);
    const snapshot: UserFileSnapshot = { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
    const bytes = readFileSync(fd);
    if (bytes.includes(0)) throw new WebchatError(`${path} is a binary file (it holds a NUL byte); it is not changed`);
    // Not UTF-8 means a legacy encoding: writing its decoded text back would replace the bytes that cannot be decoded.
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new WebchatError(`${path} is not valid UTF-8; it is not changed (a legacy encoding would be rewritten)`);
    }
    return { exists: true, snapshot, content, mode: Number(stats.mode) & 0o7777 };
  } finally {
    closeSync(fd);
  }
}

/** The mode of a file that the answer creates: the one the umask gives a new file. */
const createdMode = (): number => 0o666 & ~process.umask();

/** Writes content to target atomically, with mode: the temporary file is private (0600) until it is renamed. */
function writeWithMode(target: string, content: string, mode: number): void {
  atomicWriteFileSync(target, content, { beforeRename: ({ fd }) => fchmodSync(fd, mode) });
}

interface PlannedFile {
  path: string;
  target: string;
  current: CurrentFile;
  content: string | null;
  wholeFile: boolean;
}

/**
 * The package shows the secrets of the files masked as `MASK` (pack.ts). Two writes would lose a secret: a whole-file answer over a file that
 * holds one (its masked lines come back as the placeholder, or are dropped), and the placeholder written into a file that held none. An
 * edit that names only text the package showed is not affected.
 */
function refuseMaskedWrite(file: PlannedFile, lib: AdvisorInputLib): void {
  if (file.content === null) return;
  if (!file.current.exists) {
    if (file.content.includes(MASK)) throw refuse(file.path, `the answer writes the placeholder ${MASK} into a new file`);
    return;
  }
  const before = file.current.content ?? '';
  if (file.wholeFile && lib.maskSecrets(before) !== before) {
    throw refuse(file.path, 'the file holds a secret that the package shows masked; a whole-file answer would lose it, so change it with SEARCH/REPLACE');
  }
  if (file.content.includes(MASK) && !before.includes(MASK)) {
    throw refuse(file.path, `the answer writes the placeholder ${MASK} of a secret into the file`);
  }
}

/** The line ending of a text: CRLF when most of its line endings are CRLF, else LF. */
function eolOf(text: string): '\r\n' | '\n' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length;
  return crlf > 0 && crlf * 2 > lf ? '\r\n' : '\n';
}

/** The text with every line ending set to eol. */
const withEol = (text: string, eol: string): string => text.replace(/\r?\n/g, eol);

/** The offsets where search occurs in content as whole lines: the match starts at a line start and ends at a line end. */
function lineMatches(content: string, search: string): number[] {
  const found: number[] = [];
  for (let at = content.indexOf(search); at >= 0; at = content.indexOf(search, at + 1)) {
    const end = at + search.length;
    // A first line that starts with the byte order mark (readCurrent keeps it) starts at offset 1.
    const startsLine = at === 0 || content[at - 1] === '\n' || (at === 1 && content[0] === BOM);
    const endsLine = search.endsWith('\n') || end === content.length || content[end] === '\n' || content[end] === '\r';
    if (startsLine && endsLine) found.push(at);
  }
  return found;
}

function applyEdit(content: string, edit: WebchatEdit, path: string): string {
  const eol = eolOf(content);
  let search = withEol(edit.search, eol);
  let replace = withEol(edit.replace, eol);
  // A file with no final newline ends in its last line: a SEARCH that ends the file matches there without the newline its section adds.
  let hits = lineMatches(content, search);
  if (hits.length === 0 && search.endsWith(eol) && content.endsWith(search.slice(0, -eol.length))) {
    search = search.slice(0, -eol.length);
    if (replace.endsWith(eol)) replace = replace.slice(0, -eol.length);
    hits = lineMatches(content, search);
  }
  if (hits.length === 0) throw new WebchatError(`${path}: the SEARCH text is not in the file (as whole lines)`);
  if (hits.length > 1) throw new WebchatError(`${path}: the SEARCH text occurs more than once; it must occur exactly once`);
  const first = hits[0];
  return content.slice(0, first) + replace + content.slice(first + search.length);
}

/** Restores the files already written by a failed run, from the content and mode they had. Returns the paths that could not be restored. */
function rollBack(written: PlannedFile[]): string[] {
  const failed: string[] = [];
  for (const file of [...written].reverse()) {
    try {
      if (file.current.exists && file.current.content !== null && file.current.mode !== null) {
        writeWithMode(file.target, file.current.content, file.current.mode);
      } else {
        unlinkSync(file.target);
      }
    } catch {
      failed.push(file.path);
    }
  }
  return failed;
}

/**
 * Checks every block against the repository and, unless dryRun, writes the files.
 * Nothing is written when any block fails: the checks run on the text in memory first.
 */
export function applyWebchatBlocks(root: string, blocks: WebchatBlock[], options: { dryRun: boolean }): WebchatChange[] {
  const realRoot = safeRealpath(root, { strict: true, native: NATIVE_REALPATH });
  const planned = new Map<string, PlannedFile>();
  for (const block of blocks) {
    const target = checkedTarget(root, realRoot, block.path);
    let file = planned.get(target);
    if (file === undefined) {
      const current = readCurrent(target, block.path);
      file = { path: block.path, target, current, content: current.content, wholeFile: false };
      planned.set(target, file);
    }
    if (block.kind === 'file') {
      // A whole-file answer takes the line endings of the file it replaces (a new file gets LF), and keeps its byte order mark.
      const current = file.current.content ?? '';
      const bom = current.startsWith(BOM) && !block.content.startsWith(BOM) ? BOM : '';
      file.content = bom + withEol(block.content, eolOf(current));
      file.wholeFile = true;
    } else {
      if (file.content === null) throw new WebchatError(`${block.path} does not exist; SEARCH/REPLACE needs an existing file`);
      for (const edit of block.edits) file.content = applyEdit(file.content, edit, block.path);
    }
  }
  const lib = loadAdvisorInput();
  for (const file of planned.values()) refuseMaskedWrite(file, lib);
  const changes: WebchatChange[] = [];
  for (const file of planned.values()) {
    const action = file.wholeFile ? (file.current.exists ? 'overwrite' : 'create') : 'edit';
    changes.push({ path: file.path, action });
  }
  if (options.dryRun) return changes;
  const written: PlannedFile[] = [];
  try {
    for (const file of planned.values()) {
      if (file.content === null) continue;
      if (file.current.exists && file.current.snapshot) {
        atomicReplaceUserFileSync(file.target, file.content, file.current.snapshot);
      } else {
        writeWithMode(file.target, file.content, createdMode());
      }
      written.push(file);
    }
  } catch (error) {
    // A write that fails midway must not leave a half-applied answer: the files already written go back to their content.
    const detail = error instanceof Error ? error.message : String(error);
    const stuck = rollBack(written);
    throw new WebchatError(
      stuck.length === 0
        ? `nothing was left applied (earlier files were restored): ${detail}`
        : `partly applied; these files could not be restored: ${stuck.join(', ')}: ${detail}`,
    );
  }
  return changes;
}
