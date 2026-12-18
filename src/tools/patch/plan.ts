/**
 * Plans a parsed patch in memory. Every file the patch touches is read and changed here, in order, so a patch that
 * fails on any hunk or operation has written nothing. The plan is the list of files whose bytes change.
 */

import { readFileSync } from 'fs';
import { applyHunks } from './match.js';
import { PatchError, type PatchOperation } from './parser.js';

/** A path of the patch resolved to the file it names: `path` is where the file is read and written. */
export interface PatchTarget {
  path: string;
  exists: boolean;
}

/** Resolves a path of the patch. `mustExist` is set for Delete File and Update File. */
export type PatchTargetResolver = (file: string, mustExist: boolean) => PatchTarget;

/** One file change: `before` is its bytes now (null: absent), `after` its text once the patch has run (null: removed). */
export interface PlannedChange {
  path: string;
  before: Buffer | null;
  after: string | null;
}

interface FileState {
  before: Buffer | null;
  current: string | null;
}

/** Plans the operations in order. Throws PatchError when an operation cannot apply. */
export function planPatch(ops: PatchOperation[], resolve: PatchTargetResolver): PlannedChange[] {
  const files = new Map<string, FileState>();
  const stateOf = (target: PatchTarget, file: string): FileState => {
    let state = files.get(target.path);
    if (state === undefined) {
      const before = target.exists ? readFileSync(target.path) : null;
      state = { before, current: before === null ? null : decodeText(before, file) };
      files.set(target.path, state);
    }
    return state;
  };

  for (const op of ops) {
    if (op.kind === 'add') {
      const state = stateOf(resolve(op.path, false), op.path);
      if (state.current !== null) throw new PatchError(`Add File: ${op.path} already exists`);
      state.current = op.lines.length === 0 ? '' : `${op.lines.join('\n')}\n`;
    } else if (op.kind === 'delete') {
      const state = stateOf(resolve(op.path, true), op.path);
      if (state.current === null) throw new PatchError(`Delete File: ${op.path} does not exist`);
      state.current = null;
    } else {
      const source = resolve(op.path, true);
      const state = stateOf(source, op.path);
      if (state.current === null) throw new PatchError(`Update File: ${op.path} does not exist`);
      const { lines, keepEnd } = splitText(state.current);
      const updated = joinText(applyHunks(lines, op.hunks, op.path), keepEnd);
      if (op.moveTo === undefined) {
        state.current = updated;
      } else {
        const target = resolve(op.moveTo, false);
        if (target.path === source.path) throw new PatchError(`Move to: ${op.moveTo} is the same file as ${op.path}`);
        const moved = stateOf(target, op.moveTo);
        if (moved.current !== null) throw new PatchError(`Move to: ${op.moveTo} already exists`);
        moved.current = updated;
        state.current = null;
      }
    }
  }

  const changes: PlannedChange[] = [];
  for (const [path, state] of files) {
    if (state.before === null && state.current === null) continue;
    if (state.before !== null && state.current !== null && state.before.equals(Buffer.from(state.current, 'utf8'))) {
      continue;
    }
    changes.push({ path, before: state.before, after: state.current });
  }
  return changes;
}

/** The text of a file. A file that is not UTF-8 text is refused: a patch edits text only. */
function decodeText(bytes: Buffer, file: string): string {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new PatchError(`${file} is not UTF-8 text`);
  return text;
}

/** Lines of a text, and whether the text ends with a line break (an empty text counts as ending with one). */
function splitText(text: string): { lines: string[]; keepEnd: boolean } {
  const keepEnd = text === '' || text.endsWith('\n');
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return { lines: text === '' ? [] : body.split('\n'), keepEnd };
}

function joinText(lines: string[], keepEnd: boolean): string {
  return lines.length === 0 ? '' : lines.join('\n') + (keepEnd ? '\n' : '');
}
