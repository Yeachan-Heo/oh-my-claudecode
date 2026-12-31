/**
 * `omc memory changes` - the changes Claude Code made to the memory of this project. `--undo <id>` takes one change back
 * and keeps the later ones. Recording runs only with OMC_MEMORY_HISTORY=1; the list, --show and --clear read what is
 * already recorded.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { terminalText } from '../../lib/terminal-text.js';
import { integerOption } from '../utils/integer-option.js';
import { defaultMemoryDir, locateNativeMemory } from '../../../scripts/lib/native-memory-dir.mjs';
import {
  historyDirOf,
  memoryHistoryOn,
  readChanges,
  recordMemoryChanges,
  type MemoryChangeRow,
  type MemoryFileChange,
  type MemoryWrittenPair,
} from '../../../scripts/lib/memory-history.mjs';
import { maskModified, undoHunks, unmaskModified } from '../../../scripts/lib/line-changes.mjs';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { withStateFileLockSync } from '../../../scripts/lib/state-lock.mjs';

const DEFAULT_LIMIT = 20;
const LIST_LINES_PER_FILE = 5;
const LIST_LINE_LIMIT = 160;
const MEMORY_INDEX = 'MEMORY.md';
// The lock of index.json, named by withStateFileLockSync; the lock removes it on release.
const INDEX_LOCK_NAME = 'index.json.mutation.lock';

const AUTO_MEMORY_OFF = "Claude Code's auto memory is off for this project.";
const SETTINGS_CHOOSE_DIR =
  'The settings of this project choose where Claude Code keeps its memory, so OMC keeps no history of it.';
const RECORDING_OFF = 'Recording is off. Set OMC_MEMORY_HISTORY=1 to turn it on.';
const NOTHING_RECORDED = "No recorded changes of Claude's memory for this project.";
const CLEARED = "Removed the recorded changes of Claude's memory for this project.";
const BUSY = 'another session is writing the memory history; run the command again';

export interface MemoryChangesScope {
  /** Project directory; the current directory by default. */
  project?: string;
  /** Environment for the switch and the memory location; process.env by default. */
  env?: NodeJS.ProcessEnv;
  /** Changes to list, the newest first. */
  limit?: number;
  json?: boolean;
}

interface Outcome {
  code: number;
  message: string;
}

interface ChangedLine {
  sign: '+' | '-';
  text: string;
}

interface Plan {
  name: string;
  path: string;
  /** The text now: null when the file is absent. */
  current: string | null;
  /** The text after the undo: null when the file is to be removed. */
  after: string | null;
}

type Step = { ok: true; after: string | null } | { ok: false };

const CONFLICT: Step = { ok: false };

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function success(message: string): Outcome {
  return { code: 0, message };
}

function failure(message: string): Outcome {
  return { code: 1, message };
}

function emit(outcome: Outcome): number {
  if (outcome.code === 0) console.log(outcome.message);
  else console.error(outcome.message);
  return outcome.code;
}

function locateMemory(scope: MemoryChangesScope): { memoryDir: string } | { message: string } {
  const location = locateNativeMemory(resolve(scope.project ?? process.cwd()), scope.env ?? process.env);
  if (location.dir !== null) return { memoryDir: location.dir };
  return { message: location.reason === 'off' ? AUTO_MEMORY_OFF : SETTINGS_CHOOSE_DIR };
}

// The text the history compares: CRLF read as LF and the modified line masked, as the recording does.
function comparable(raw: string): string {
  return maskModified(raw.replace(/\r\n/g, '\n')).text;
}

// Puts CRLF line ends back when the file had them.
function restoreLineEndings(text: string, raw: string): string {
  return raw.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text;
}

// The path of a memory file named by the history: a plain *.md name directly in the memory folder, else null.
function memoryFile(memoryDir: string, name: string): string | null {
  const plain = basename(name) === name && !name.includes('\\') && name.endsWith('.md') && !name.startsWith('.');
  return plain ? join(memoryDir, name) : null;
}

// The text of a memory file: null when it is absent, undefined when the entry is a link or not a regular file.
function currentOf(path: string): string | null | undefined {
  try {
    return lstatSync(path).isFile() ? readFileSync(path, 'utf8') : undefined;
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function writerOf(row: MemoryChangeRow): string {
  if (row.undoes !== undefined) return `undo of ${row.undoes}`;
  if (row.event === 'relocate') return 'copied from an earlier path';
  if (row.certain) return `session ${row.session}`;
  return row.session ? `writer unknown, noticed by session ${row.session}` : 'writer unknown';
}

function headerOf(row: MemoryChangeRow): string {
  const at = row.at.replace(/\.\d+Z$/, 'Z');
  return terminalText(`${row.id}  ${at}  ${writerOf(row)}`);
}

// The lines a change added (+) and removed (-), empty lines left out, in the order of the change.
function changedLinesOf(file: MemoryFileChange): ChangedLine[] {
  const lines: ChangedLine[] = [];
  if (file.kind === 'edit') {
    for (const hunk of file.hunks) {
      for (const text of hunk.removed) lines.push({ sign: '-', text });
      for (const text of hunk.added) lines.push({ sign: '+', text });
    }
  } else {
    const sign = file.kind === 'create' ? '+' : '-';
    for (const text of file.text.split('\n')) lines.push({ sign, text });
  }
  return lines.filter((line) => line.text !== '');
}

function fileHeaderOf(file: MemoryFileChange, lines: ChangedLine[]): string {
  const plus = lines.filter((line) => line.sign === '+').length;
  return terminalText(`   ${file.name} +${plus} -${lines.length - plus}`);
}

function clip(text: string): string {
  return text.length > LIST_LINE_LIMIT ? `${text.slice(0, LIST_LINE_LIMIT - 3)}...` : text;
}

function printListed(row: MemoryChangeRow): void {
  console.log(headerOf(row));
  for (const file of row.files) {
    const lines = changedLinesOf(file);
    console.log(fileHeaderOf(file, lines));
    for (const line of lines.slice(0, LIST_LINES_PER_FILE)) {
      console.log(`     ${line.sign} ${clip(terminalText(line.text))}`);
    }
    const more = lines.length - LIST_LINES_PER_FILE;
    if (more > 0) console.log(`     ${more} more lines: omc memory changes --show ${terminalText(row.id)}`);
  }
}

function printAll(row: MemoryChangeRow): void {
  console.log(headerOf(row));
  for (const file of row.files) {
    const lines = changedLinesOf(file);
    console.log(fileHeaderOf(file, lines));
    for (const line of lines) console.log(`     ${line.sign} ${terminalText(line.text)}`);
  }
}

function unknownChange(id: string): string {
  return `unknown change "${terminalText(id)}" (see: omc memory changes)`;
}

/** `omc memory changes`: the newest changes first. With the switch on, changes not noticed yet are recorded first. */
export async function memoryChangesListCommand(scope: MemoryChangesScope = {}): Promise<number> {
  const located = locateMemory(scope);
  if ('message' in located) {
    if (scope.json) {
      console.log('[]');
      console.error(located.message);
    } else {
      console.log(located.message);
    }
    return 0;
  }
  const on = memoryHistoryOn(scope.env ?? process.env);
  if (on) recordMemoryChanges({ memoryDir: located.memoryDir, sessionId: '', event: 'cli' });
  const rows = readChanges(located.memoryDir).reverse().slice(0, scope.limit ?? DEFAULT_LIMIT);
  if (scope.json) {
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }
  if (rows.length === 0) {
    console.log(NOTHING_RECORDED);
    if (!on) console.log(RECORDING_OFF);
    return 0;
  }
  for (const row of rows) printListed(row);
  return 0;
}

/** `omc memory changes --show <id>`: every line of one change. */
export async function memoryChangesShowCommand(id: string, scope: MemoryChangesScope = {}): Promise<number> {
  const located = locateMemory(scope);
  if ('message' in located) return emit(failure(located.message));
  const row = readChanges(located.memoryDir).find((candidate) => candidate.id === id);
  if (row === undefined) return emit(failure(unknownChange(id)));
  if (scope.json) {
    console.log(JSON.stringify(row, null, 2));
    return 0;
  }
  printAll(row);
  return 0;
}

// True when the change has an undo row that is not undone itself. An undo of an undo counts like any other change.
function isUndone(rows: MemoryChangeRow[], id: string, memo = new Map<string, boolean>()): boolean {
  const known = memo.get(id);
  if (known !== undefined) return known;
  memo.set(id, false);
  const undone = rows.some((row) => row.undoes === id && !isUndone(rows, row.id, memo));
  memo.set(id, undone);
  return undone;
}

// The new text of a file for one file of a change, or CONFLICT when a later change touches the same lines.
function undoFile(file: MemoryFileChange, current: string | null): Step {
  if (file.kind === 'edit') {
    if (current === null) return CONFLICT;
    const masked = maskModified(current.replace(/\r\n/g, '\n'));
    const result = undoHunks(masked.text, file.hunks, { appendAtEnd: file.name === MEMORY_INDEX });
    if (!result.ok) return CONFLICT;
    return { ok: true, after: restoreLineEndings(unmaskModified(result.text, masked.line), current) };
  }
  if (file.kind === 'delete') {
    // A deleted file comes back only when nothing is there now; the stored text is the masked one.
    if (current === null) return { ok: true, after: file.text };
    return comparable(current) === file.text ? { ok: true, after: current } : CONFLICT;
  }
  // A created file goes away, unless it still holds the same text or only lines that a later change added.
  if (current === null || comparable(current) === file.text) return { ok: true, after: null };
  if (file.text === '' || file.name !== MEMORY_INDEX) return CONFLICT;
  return removeCreatedLines(file.text, current);
}

// Takes the lines a change created out of MEMORY.md and keeps the lines written before and after them. The created block must
// occur exactly once in the text; otherwise it is not known which lines to take out, so the undo conflicts.
function removeCreatedLines(text: string, current: string): Step {
  const block = text.split('\n');
  if (block[block.length - 1] === '') block.pop();
  const masked = maskModified(current.replace(/\r\n/g, '\n'));
  const lines = masked.text.split('\n');
  const starts: number[] = [];
  for (let at = 0; at + block.length <= lines.length; at++) {
    if (block.every((line, k) => lines[at + k] === line)) starts.push(at);
  }
  if (starts.length !== 1) return CONFLICT;
  const [at] = starts;
  const kept = [...lines.slice(0, at), ...lines.slice(at + block.length)].join('\n');
  const left = unmaskModified(kept, masked.line);
  return { ok: true, after: left.split('\n').some((line) => line !== '') ? restoreLineEndings(left, current) : null };
}

function conflictMessage(id: string, name: string): string {
  return (
    `change ${terminalText(id)} cannot be undone: later changes touch the same lines of ${terminalText(name)}. ` +
    `Nothing was changed. To see the full text, run: omc memory changes --show ${terminalText(id)}`
  );
}

// A restored text gets the time of the undo in place of the masked modified field, so the file does not keep the mask.
function stampModified(text: string, now: string): string {
  return text.replace(/^([ \t]*modified:) \*(\r?)$/gm, `$1 ${now}$2`);
}

// Computes the new text of every file of the change without writing anything.
function planUndo(memoryDir: string, row: MemoryChangeRow, now: string): { plans: Plan[] } | { message: string } {
  const plans: Plan[] = [];
  for (const file of row.files) {
    const path = memoryFile(memoryDir, file.name);
    if (path === null) {
      return {
        message: `change ${terminalText(row.id)} cannot be undone: ${terminalText(file.name)} is not a memory file of this project. Nothing was changed.`,
      };
    }
    const current = currentOf(path);
    if (current === undefined) {
      return {
        message: `change ${terminalText(row.id)} cannot be undone: ${terminalText(file.name)} is a link, not a plain file. Nothing was changed.`,
      };
    }
    const step = undoFile(file, current);
    if (!step.ok) return { message: conflictMessage(row.id, file.name) };
    plans.push({ name: file.name, path, current, after: step.after === null ? null : stampModified(step.after, now) });
  }
  return { plans };
}

function writePlan(plan: Plan): void {
  if (plan.after === null) unlinkSync(plan.path);
  else atomicWriteFileSync(plan.path, plan.after);
}

// Writes back the text a plan replaced. False when that fails too.
function putBack(plan: Plan): boolean {
  try {
    if (plan.current === null) unlinkSync(plan.path);
    else atomicWriteFileSync(plan.path, plan.current);
    return true;
  } catch {
    return false;
  }
}

// The undo itself. Runs under the index lock, so a hook that waits for the lock records after it.
function undoUnderLock(memoryDir: string, id: string): Outcome {
  // Changes nobody recorded yet get their own row first, so the undo does not take them back.
  recordMemoryChanges({ memoryDir, sessionId: '', event: 'cli' });
  const rows = readChanges(memoryDir);
  const row = rows.find((candidate) => candidate.id === id);
  if (row === undefined) return failure(unknownChange(id));
  if (isUndone(rows, id)) return failure(`change ${terminalText(id)} is already undone`);
  const planned = planUndo(memoryDir, row, new Date().toISOString());
  if (!('plans' in planned)) return failure(planned.message);
  const { plans } = planned;
  if (plans.some((plan) => currentOf(plan.path) !== plan.current)) {
    return failure('the memory changed while undoing; run the command again');
  }
  const changing = plans.filter((candidate) => candidate.after !== candidate.current);
  if (changing.length === 0) {
    return success(`The memory already holds the text from before change ${terminalText(id)}; nothing was written.`);
  }
  const done: Plan[] = [];
  for (const plan of changing) {
    try {
      writePlan(plan);
    } catch {
      const stuck = [...done].reverse().filter((written) => !putBack(written)).map((written) => terminalText(written.name));
      const name = terminalText(plan.name);
      return failure(
        stuck.length === 0
          ? `could not write ${name}; the memory was put back as it was`
          : `could not write ${name}; could not put back ${stuck.join(', ')}`,
      );
    }
    done.push(plan);
  }
  // The text right before and right after each write, so the undo is recorded as a certain row.
  const own: Record<string, MemoryWrittenPair> = {};
  for (const plan of plans) own[plan.name] = { before: plan.current, after: plan.after };
  const names = plans.map((plan) => terminalText(plan.name)).join(', ');
  try {
    recordMemoryChanges({ memoryDir, sessionId: '', event: 'undo', undoes: id, own });
  } catch (error) {
    return failure(
      `change ${terminalText(id)} was undone in ${names}; the files are restored, but the history was not written: ${errorMessage(error)}`,
    );
  }
  return success(`Undid change ${terminalText(id)}: ${names}`);
}

/** `omc memory changes --undo <id>`: takes one change back, keeping the later ones. Needs OMC_MEMORY_HISTORY=1. */
export async function memoryChangesUndoCommand(id: string, scope: MemoryChangesScope = {}): Promise<number> {
  if (scope.json) return emit(failure('--json cannot be used with --undo.'));
  const located = locateMemory(scope);
  if ('message' in located) return emit(failure(located.message));
  if (!memoryHistoryOn(scope.env ?? process.env)) return emit(failure(RECORDING_OFF));
  const { memoryDir } = located;
  const run: { outcome?: Outcome } = {};
  try {
    withStateFileLockSync(
      join(historyDirOf(memoryDir), 'index.json'),
      () => {
        run.outcome = undoUnderLock(memoryDir, id);
      },
      true,
      50,
      2000,
      3000,
      10000,
    );
  } catch (error) {
    return emit(failure(`could not undo change ${terminalText(id)}: ${errorMessage(error)}`));
  }
  // No outcome means the callback did not run: another process held the lock.
  return emit(run.outcome ?? failure(BUSY));
}

// Every entry of the history folder but the index lock, which the lock removes on release.
function removeAllButLock(dir: string): void {
  for (const entry of readdirSync(dir)) {
    if (entry !== INDEX_LOCK_NAME) rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

/** `omc memory changes --clear`: deletes the recorded changes of this project only. */
export async function memoryChangesClearCommand(scope: MemoryChangesScope = {}): Promise<number> {
  if (scope.json) return emit(failure('--json cannot be used with --clear.'));
  const directory = resolve(scope.project ?? process.cwd());
  const env = scope.env ?? process.env;
  // The folder the list reads; the default folder of the project only when no folder is located (the auto memory is off, or
  // the project settings name another one).
  const dir = historyDirOf(locateNativeMemory(directory, env).dir ?? defaultMemoryDir(directory, env));
  if (!existsSync(dir)) return emit(success(CLEARED));
  const run: { cleared?: boolean } = {};
  withStateFileLockSync(
    join(dir, 'index.json'),
    () => {
      removeAllButLock(dir);
      run.cleared = true;
    },
    true,
    50,
    2000,
    3000,
    10000,
  );
  if (!run.cleared) return emit(failure(BUSY));
  // The lock file is gone after the release; the folder goes with it, unless a writer put a file in it meanwhile.
  try {
    rmdirSync(dir);
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') {
      return emit(failure('the recorded changes were written while clearing; run the command again'));
    }
  }
  return emit(success(CLEARED));
}

interface MemoryChangesOptions {
  limit: number;
  show?: string;
  undo?: string;
  clear?: boolean;
  json?: boolean;
  project?: string;
}

/** Registers `omc memory changes` with --limit, --show, --undo, --clear, --json and --project. */
export function registerMemoryChangesCommand(memoryCmd: Command): void {
  memoryCmd
    .command('changes')
    .description(
      'List the changes Claude Code made to the memory of this project; --undo takes one back (records only with OMC_MEMORY_HISTORY=1)',
    )
    .option('--limit <n>', 'Changes to list, the newest first', integerOption(1), DEFAULT_LIMIT)
    .option('--show <id>', 'Print every line of one change')
    .option('--undo <id>', 'Take one change back and keep the later ones')
    .option('--clear', 'Delete the recorded changes of this project')
    .option('--json', 'Output as JSON')
    .option('--project <dir>', 'Project directory; the current directory by default')
    .action(async (options: MemoryChangesOptions) => {
      const picked = [options.show, options.undo, options.clear].filter((value) => value !== undefined && value !== false);
      if (picked.length > 1) {
        console.error('Use only one of --show, --undo and --clear.');
        process.exitCode = 1;
        return;
      }
      const scope: MemoryChangesScope = { project: options.project, limit: options.limit, json: options.json };
      if (options.show !== undefined) process.exitCode = await memoryChangesShowCommand(options.show, scope);
      else if (options.undo !== undefined) process.exitCode = await memoryChangesUndoCommand(options.undo, scope);
      else if (options.clear) process.exitCode = await memoryChangesClearCommand(scope);
      else process.exitCode = await memoryChangesListCommand(scope);
    });
}
