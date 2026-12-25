/* global process */
// processTable of scripts/provider/provider-quota-guard.cjs: off Linux the process table is read with `ps`, run with LC_ALL=C.
// An empty or unparsable table is an error, and stopMatching logs it to quota-guard.log instead of stopping nothing silently.
// The `ps` on PATH is a stub that records its LC_ALL and prints the table given per test. The platform is set to darwin while the
// module loads (LINUX is read at load time) and restored right after. POSIX only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const GUARD = fileURLToPath(new URL('../../../scripts/provider/provider-quota-guard.cjs', import.meta.url));
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
const originalPath = process.env.PATH;
const originalLcAll = process.env.LC_ALL;

const root = realpathSync(mkdtempSync(join(tmpdir(), 'quota-process-table-')));
const stubDir = join(root, 'bin');
const envLog = join(root, 'ps-lc-all.txt');
const ROWS = [
  '    1     0 Mon Dec 21 10:00:00 2026 /sbin/init',
  '   42     1 Mon Dec 21 10:00:01 2026 worker --marker',
];

// Replaces the ps stub: it records LC_ALL, then runs the given shell body (the table it prints, or a failure).
const stubPs = (body) => {
  mkdirSync(stubDir, { recursive: true });
  const ps = join(stubDir, 'ps');
  writeFileSync(ps, ['#!/bin/sh', `echo "$LC_ALL" >> ${envLog}`, body].join('\n') + '\n');
  chmodSync(ps, 0o755);
};
const echoRows = (rows) => rows.map((row) => `echo '${row}'`).join('\n');

// Loads the guard as on macOS (the process table is used there); the module keeps its platform decision after the restore.
function loadGuardAsDarwin() {
  delete require.cache[require.resolve(GUARD)];
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    return require(GUARD);
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
  }
}

let guard;

beforeAll(() => {
  process.env.PATH = `${stubDir}${delimiter}${originalPath}`;
  process.env.LC_ALL = 'de_DE.UTF-8'; // not C: the stub must see C only if the guard sets it
  guard = loadGuardAsDarwin();
});

afterAll(() => {
  process.env.PATH = originalPath;
  if (originalLcAll === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = originalLcAll;
  rmSync(root, { recursive: true, force: true });
});

describe('quota guard process table (ps)', () => {
  it('ps is run with LC_ALL=C and its rows are parsed into the children of a pid', () => {
    stubPs(echoRows(ROWS));
    rmSync(envLog, { force: true });
    const tree = guard.descendantTree(1, new Set());
    expect(readFileSync(envLog, 'utf8').trim().split('\n')).toEqual(['C']);
    expect(tree).toEqual([{ pid: 42, start: 'Mon Dec 21 10:00:01 2026' }]);
  });

  it('an empty process table is an error, not an empty tree', () => {
    stubPs('exit 0');
    expect(() => guard.descendantTree(1, new Set())).toThrow(/ps process table unreadable/);
  });

  it('a failing ps is an error', () => {
    stubPs('exit 1');
    expect(() => guard.descendantTree(1, new Set())).toThrow(/ps process table unreadable/);
  });

  it('output without a readable row is an error (the output format is not the one parsed)', () => {
    stubPs("echo 'no table here'");
    expect(() => guard.descendantTree(1, new Set())).toThrow(/ps process table has no readable rows/);
  });

  it('stopMatching logs an unreadable table to quota-guard.log and stops nothing', () => {
    stubPs('exit 0');
    const dir = realpathSync(mkdtempSync(join(root, 'state-')));
    const stopped = guard.stopMatching('provider-quota-guard-no-such-marker', dir, {});
    expect(stopped).toBe(0);
    expect(readFileSync(join(dir, 'quota-guard.log'), 'utf8')).toMatch(/process table unreadable \(ps process table unreadable\)/);
  });
});
