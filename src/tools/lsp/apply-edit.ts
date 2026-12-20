/**
 * Apply an LSP WorkspaceEdit to files on disk (opt-in, see lspApplyEnabled).
 *
 * Every target is validated and its new content computed before anything is
 * written. Writes go through atomicWriteBatchSync. That is not a multi-file
 * transaction: a crash between renames can leave a prefix of the batch applied.
 *
 * Positions are read as UTF-16 code units, the LSP default encoding.
 */

import { readFileSync, realpathSync, statSync } from 'fs';
import { isAbsolute, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { atomicWriteBatchSync } from '../../lib/atomic-write.js';
import type { Position, WorkspaceEdit } from './client.js';

/** Set OMC_LSP_APPLY=1 to let LSP tools write edits to disk. Default off. */
export function lspApplyEnabled(): boolean {
  return process.env.OMC_LSP_APPLY === '1';
}

export interface ApplyWorkspaceEditOptions {
  /** Edited files must resolve inside this directory (host path). */
  workspaceRoot: string;
  /** Text the server read for the document, or undefined when the server does not hold it open. */
  openText: (filePath: string) => string | undefined;
}

export interface AppliedWorkspaceEdit {
  /** Real paths of the files that were written. */
  files: string[];
  /** Number of text edits applied across those files. */
  edits: number;
}

interface TextEdit {
  range: { start: Position; end: Position };
  newText: string;
}

/** Edit entries as the server sends them; resource operations carry `kind`. */
interface DocumentChange {
  kind?: string;
  textDocument?: { uri: string };
  edits?: TextEdit[];
}

interface PlannedFile {
  path: string;
  content: string;
  mode: number;
  edits: number;
}

function refuse(message: string): never {
  throw new Error(`refused: ${message}`);
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  const escapes = rel === '..' || rel.startsWith(`..${sep}`);
  return rel !== '' && !escapes && !isAbsolute(rel);
}

function pathOfUri(uri: string): string {
  if (!uri.startsWith('file://')) refuse(`not a file URI: ${uri}`);
  try {
    return resolve(fileURLToPath(uri));
  } catch {
    refuse(`invalid file URI: ${uri}`);
  }
}

/**
 * Group edits by file. Each batch keeps its own boundary: the batches of one file apply in order.
 * `documentChanges` takes precedence over `changes` when it has entries (LSP 3.17); an empty list leaves `changes` in use.
 */
function groupEdits(edit: WorkspaceEdit): Map<string, TextEdit[][]> {
  const byPath = new Map<string, TextEdit[][]>();
  const add = (path: string, edits: TextEdit[]): void => {
    if (edits.length > 0) byPath.set(path, [...(byPath.get(path) ?? []), edits]);
  };

  if (!edit.documentChanges?.length) {
    for (const [uri, edits] of Object.entries(edit.changes ?? {})) {
      add(pathOfUri(uri), edits);
    }
  }

  for (const change of (edit.documentChanges ?? []) as DocumentChange[]) {
    if (change.kind !== undefined) {
      refuse(`resource operation "${change.kind}" is not supported`);
    }
    if (!change.textDocument || !change.edits) {
      refuse('malformed document change');
    }
    add(pathOfUri(change.textDocument.uri), change.edits);
  }

  return byPath;
}

/** Offsets of line starts; \n, \r\n and lone \r all end a line. */
function lineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code === 10) {
      starts.push(i + 1);
    } else if (code === 13) {
      if (content.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    }
  }
  return starts;
}

/** Offset of a position. A character past the end of its line is clamped to the line end. */
function offsetOf(content: string, starts: number[], position: Position): number {
  const start = starts[position.line];
  if (start === undefined) refuse(`line ${position.line + 1} is outside the file`);
  if (!Number.isInteger(position.character) || position.character < 0) {
    refuse(`invalid character ${position.character} on line ${position.line + 1}`);
  }
  let end = start;
  while (end < content.length && content[end] !== '\n' && content[end] !== '\r') end++;
  return Math.min(start + position.character, end);
}

function applyTextEdits(content: string, edits: TextEdit[], path: string): string {
  const starts = lineStarts(content);
  const spans = edits
    .map((edit) => ({
      start: offsetOf(content, starts, edit.range.start),
      end: offsetOf(content, starts, edit.range.end),
      newText: edit.newText,
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  let out = '';
  let cursor = 0;
  let previousEnd = 0;
  for (const span of spans) {
    if (span.end < span.start) refuse(`inverted range in ${path}`);
    if (span.start < previousEnd) refuse(`overlapping edits in ${path}`);
    out += content.slice(cursor, span.start) + span.newText;
    cursor = span.end;
    previousEnd = span.end;
  }
  return out + content.slice(cursor);
}

/** The real path decides: a link inside the root is allowed only when its target is inside the root too. */
function planFile(path: string, batches: TextEdit[][], rootReal: string, serverText: string | undefined): PlannedFile {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    refuse(`file not found: ${path}`);
  }
  if (!isInside(rootReal, real)) refuse(`outside workspace root: ${path}`);

  const stat = statSync(real);
  if (!stat.isFile()) refuse(`not a regular file: ${path}`);

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(real));
  } catch {
    refuse(`not UTF-8: ${path}`);
  }
  // The positions are the server's view of the file: they are valid only while the file still reads the same.
  if (serverText !== undefined && serverText !== text) refuse(`changed since the language server read it: ${path}`);

  return {
    path: real,
    content: batches.reduce((content, edits) => applyTextEdits(content, edits, path), text),
    mode: stat.mode & 0o777,
    edits: batches.reduce((sum, edits) => sum + edits.length, 0),
  };
}

/**
 * Apply a WorkspaceEdit to files on disk. Throws `refused: ...` before writing
 * anything when a file or edit is not allowed.
 */
export function applyWorkspaceEdit(
  edit: WorkspaceEdit,
  options: ApplyWorkspaceEditOptions,
): AppliedWorkspaceEdit {
  const rootReal = realpathSync(resolve(options.workspaceRoot));
  const planned: PlannedFile[] = [];
  const seen = new Set<string>();

  for (const [path, batches] of groupEdits(edit)) {
    const file = planFile(path, batches, rootReal, options.openText(path));
    if (seen.has(file.path)) refuse(`two edits target the same file: ${file.path}`);
    seen.add(file.path);
    planned.push(file);
  }

  if (planned.length > 0) {
    atomicWriteBatchSync(planned.map((file) => ({ path: file.path, content: file.content, mode: file.mode })));
  }

  return {
    files: planned.map((file) => file.path),
    edits: planned.reduce((sum, file) => sum + file.edits, 0),
  };
}
