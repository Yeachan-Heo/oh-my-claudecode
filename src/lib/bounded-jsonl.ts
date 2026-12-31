import { appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from 'fs';
import { dirname } from 'path';
import { atomicWriteFileSync } from './atomic-write.js';
import { lockPathFor, withFileLockSync } from './file-lock.js';
import { parseJsonLines } from './jsonl.js';

const LOCK_TIMEOUT_MS = 1000;

/**
 * Appends `row` to a JSONL file under the file lock. Rows that `retain` does not keep are capped: once there are more than
 * `2 * keep` of them, only the newest `keep` stay, and the file is rewritten atomically with every retained row, in the
 * order they were written. A writer that cannot take the lock throws.
 *
 * With `durable`, the appended row is fsynced, and when the file does not end with a newline (a write was cut short) a newline
 * is written first, so the row is not glued to the cut line and lost with it.
 */
export function appendBoundedJsonl(
  file: string,
  row: object,
  options: { keep: number; retain?: (row: unknown) => boolean; durable?: boolean },
): void {
  mkdirSync(dirname(file), { recursive: true });
  const retained = options.retain ?? (() => false);
  withFileLockSync(lockPathFor(file), () => {
    const rows: unknown[] = [...readJsonlRows(file), row];
    const plain = rows.flatMap((value, index) => (retained(value) ? [] : [index]));
    if (plain.length <= 2 * options.keep) {
      appendLine(file, `${JSON.stringify(row)}\n`, options.durable === true);
      return;
    }
    const dropped = new Set(plain.slice(0, plain.length - options.keep));
    const kept = rows.filter((_, index) => !dropped.has(index));
    atomicWriteFileSync(file, kept.map((value) => `${JSON.stringify(value)}\n`).join(''));
  }, { timeoutMs: LOCK_TIMEOUT_MS });
}

/** Appends one line. Durable: a newline first when the file does not end with one, and an fsync after the write. */
function appendLine(file: string, line: string, durable: boolean): void {
  if (!durable) {
    appendFileSync(file, line);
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
    writeSync(fd, prefix + line);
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
