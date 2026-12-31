import { appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from 'fs';
import { dirname } from 'path';
import { atomicWriteFileSync } from './atomic-write.js';
import { lockPathFor, withFileLockSync } from './file-lock.js';
import { parseJsonLines } from './jsonl.js';

const LOCK_TIMEOUT_MS = 1000;

export interface BoundedJsonlOptions {
  /** Once there are more than `2 * keep` rows that `retain` does not keep, only the newest `keep` of them stay. */
  keep: number;
  /** Rows it returns true for are never dropped and do not count towards `keep`. */
  retain?: (row: unknown) => boolean;
  /**
   * The appended rows are fsynced, and a newline is written first when the file ends in a cut-short line, so the new rows are not
   * glued to it and lost with it. A write that stores fewer bytes than the data throws.
   */
  durable?: boolean;
  /** Called under the lock with the rows the file holds before the append. False: nothing is written. */
  when?: (rows: unknown[]) => boolean;
}

/**
 * Appends `rows` to a JSONL file under the file lock, one line per row, and returns true. Rows that `retain` does not keep are capped:
 * once there are more than `2 * keep` of them, only the newest `keep` stay, and the file is rewritten atomically with every retained
 * row, in the order they were written. A writer that cannot take the lock throws. An empty list, or a `when` that declines, writes
 * nothing and returns false.
 */
export function appendBoundedJsonl(file: string, rows: object | readonly object[], options: BoundedJsonlOptions): boolean {
  const incoming: readonly object[] = isRowList(rows) ? rows : [rows];
  if (incoming.length === 0) return false;
  mkdirSync(dirname(file), { recursive: true });
  const retained = options.retain ?? (() => false);
  return withFileLockSync(lockPathFor(file), () => {
    const existing = readJsonlRows(file);
    if (options.when !== undefined && !options.when(existing)) return false;
    const all: unknown[] = [...existing, ...incoming];
    const plain = all.flatMap((value, index) => (retained(value) ? [] : [index]));
    if (plain.length <= 2 * options.keep) {
      appendLine(file, incoming.map(lineOf).join(''), options.durable === true);
      return true;
    }
    const dropped = new Set(plain.slice(0, plain.length - options.keep));
    const kept = all.filter((_, index) => !dropped.has(index));
    atomicWriteFileSync(file, kept.map(lineOf).join(''));
    return true;
  }, { timeoutMs: LOCK_TIMEOUT_MS });
}

function isRowList(rows: object | readonly object[]): rows is readonly object[] {
  return Array.isArray(rows);
}

function lineOf(row: unknown): string {
  return `${JSON.stringify(row)}\n`;
}

/** Appends `text`, which holds whole lines. Durable: a newline first when the file does not end with one, and an fsync after the write. */
function appendLine(file: string, text: string, durable: boolean): void {
  if (!durable) {
    appendFileSync(file, text);
    return;
  }
  const fd = openSync(file, 'a+');
  try {
    const size = fstatSync(fd).size;
    let prefix = '';
    if (size > 0) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) prefix = '\n';
    }
    const data = prefix + text;
    const expected = Buffer.byteLength(data);
    const written = writeSync(fd, data);
    if (written !== expected) throw new Error(`short write to ${file}: ${written} of ${expected} bytes`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The rows of a JSONL file, oldest first. A missing file has none; a line that does not parse is skipped. */
export function readJsonlRows(file: string): unknown[] {
  if (!existsSync(file)) return [];
  return parseJsonLines<unknown>(readFileSync(file, 'utf8'));
}
