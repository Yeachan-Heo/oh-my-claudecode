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

import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicReplaceUserFileSync, atomicWriteFileSync, type UserFileSnapshot } from '../../lib/atomic-write.js';
import { safeRealpath } from '../../lib/safe-realpath.js';
import { type AdvisorInputLib, loadAdvisorInput } from './advisor-input.js';
import { WebchatError } from './types.js';

const FENCE = /^(`{3,})/;
/** The text the package shows in place of a secret (redactPatterns in scripts/provider/lib/advisor-input.cjs). */
const MASK = '[REDACTED]';
const PATH_LINE = /^[A-Za-z0-9._@+\-/]+$/;
const SEARCH_MARKER = '<<<<<<< SEARCH';
const DIVIDER = '=======';
const REPLACE_MARKER = '>>>>>>> REPLACE';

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

/** The path on the line directly above index, or null when that line is not a bare path. */
function pathAbove(lines: string[], index: number): string | null {
  if (index === 0) return null;
  const candidate = lines[index - 1].trim().replace(/^[`*]+|[`*]+$/g, '');
  return PATH_LINE.test(candidate) ? candidate : null;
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

function closingFence(lines: string[], from: number, ticks: string, openedAt: number): number {
  for (let j = from; j < lines.length; j++) {
    if (lines[j].trim() === ticks) return j;
  }
  throw new WebchatError(`the fenced block opened at line ${openedAt} is not closed (the answer may be cut off)`);
}

function blockFromBody(path: string, body: string[], openedAt: number): WebchatBlock {
  if (!body.some((line) => line.trim() === SEARCH_MARKER)) {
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
 * Reads every block of an answer. A fenced block with no path line above it is prose
 * and is skipped; a block that cannot be read (a fence never closed, a broken section)
 * is a WebchatError, so a cut-off answer changes nothing.
 */
export function parseWebchatBlocks(text: string): WebchatBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: WebchatBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const fence = FENCE.exec(trimmed);
    if (fence) {
      const close = closingFence(lines, i + 1, fence[1], i + 1);
      const body = lines.slice(i + 1, close);
      const path = pathAbove(lines, i);
      if (path !== null) {
        blocks.push(blockFromBody(path, body, i + 1));
      } else if (body.some((line) => line.trim() === SEARCH_MARKER)) {
        throw new WebchatError(`line ${i + 1}: SEARCH/REPLACE sections without a path line above the fence`);
      }
      i = close;
    } else if (trimmed === SEARCH_MARKER) {
      const path = pathAbove(lines, i);
      if (path === null) throw new WebchatError(`line ${i + 1}: SEARCH/REPLACE section without a path line above it`);
      const parsed = parseSections(lines, i);
      blocks.push({ kind: 'edit', path, edits: parsed.edits });
      i = parsed.next - 1;
    }
  }
  return blocks;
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
  for (const part of parts) {
    current = join(current, part);
    const stats = lstatOrNull(current);
    if (stats === null) break;
    if (stats.isSymbolicLink()) throw refuse(path, 'symbolic links are not followed');
  }
  const realRel = relative(realRoot, safeRealpath(absolute, { strict: true }));
  if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw refuse(path, 'it resolves outside the repository');
  }
  return absolute;
}

interface CurrentFile {
  exists: boolean;
  snapshot: UserFileSnapshot | null;
  content: string | null;
}

function readCurrent(target: string, path: string): CurrentFile {
  let fd: number;
  try {
    fd = openSync(target, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, snapshot: null, content: null };
    throw new WebchatError(`${path}: ${(error as Error).message}`);
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile()) throw new WebchatError(`${path} is not a regular file`);
    const snapshot: UserFileSnapshot = { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
    return { exists: true, snapshot, content: readFileSync(fd, 'utf-8') };
  } finally {
    closeSync(fd);
  }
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
  if (file.content === null || !file.current.exists) return;
  const before = file.current.content ?? '';
  if (file.wholeFile && lib.redactPatterns(before) !== before) {
    throw refuse(file.path, 'the file holds a secret that the package shows masked; a whole-file answer would lose it, so change it with SEARCH/REPLACE');
  }
  if (file.content.includes(MASK) && !before.includes(MASK)) {
    throw refuse(file.path, `the answer writes the placeholder ${MASK} of a secret into the file`);
  }
}

function applyEdit(content: string, edit: WebchatEdit, path: string): string {
  const first = content.indexOf(edit.search);
  if (first < 0) throw new WebchatError(`${path}: the SEARCH text is not in the file`);
  if (content.indexOf(edit.search, first + 1) >= 0) {
    throw new WebchatError(`${path}: the SEARCH text occurs more than once; it must occur exactly once`);
  }
  return content.slice(0, first) + edit.replace + content.slice(first + edit.search.length);
}

/**
 * Checks every block against the repository and, unless dryRun, writes the files.
 * Nothing is written when any block fails: the checks run on the text in memory first.
 */
export function applyWebchatBlocks(root: string, blocks: WebchatBlock[], options: { dryRun: boolean }): WebchatChange[] {
  const realRoot = safeRealpath(root, { strict: true });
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
      file.content = block.content;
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
  for (const file of planned.values()) {
    if (file.content === null) continue;
    if (file.current.exists && file.current.snapshot) {
      atomicReplaceUserFileSync(file.target, file.content, file.current.snapshot);
    } else {
      atomicWriteFileSync(file.target, file.content);
    }
  }
  return changes;
}
