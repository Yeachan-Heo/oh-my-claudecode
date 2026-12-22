import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteDeepCandidates,
  listTempTracked,
  TEMP_CLEANUP_LOG,
} from '../../../scripts/lib/temp-tracker.mjs';
import { runTmpCommand } from '../commands/tmp.js';

const HOUR_MS = 60 * 60 * 1000;
const LARGE_BYTES = 501 * 1024 * 1024;

let base: string;
let tmp: string;
let outside: string;
let project: string;
let stateDir: string;
let savedTmpdir: string | undefined;

function setAge(path: string, hours: number): void {
  const when = new Date(Date.now() - hours * HOUR_MS);
  utimesSync(path, when, when);
}

function makeDir(name: string, hours: number): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'work.txt'), 'x');
  setAge(dir, hours);
  return dir;
}

function listedPaths(output: string): string[] {
  return output
    .split('\n')
    .filter((line) => line.startsWith('  '))
    .map((line) => line.trim());
}

// os.tmpdir() reads TEMP and TMP on Windows, so they point at the test root as well.
const savedTempVars: Record<string, string | undefined> = {};

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'omc-tmp-deep-'));
  tmp = join(base, 'tmp');
  outside = join(base, 'projekt');
  project = join(base, 'project');
  mkdirSync(tmp, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(project, { recursive: true });
  // A git project: the state root is <project>/.omc, the same as the command resolves.
  execFileSync('git', ['init', '-q'], { cwd: project });
  stateDir = join(project, '.omc', 'state');
  savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  for (const name of ['TEMP', 'TMP']) {
    savedTempVars[name] = process.env[name];
    process.env[name] = tmp;
  }
});

afterEach(() => {
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  for (const name of ['TEMP', 'TMP']) {
    if (savedTempVars[name] === undefined) delete process.env[name];
    else process.env[name] = savedTempVars[name];
  }
  rmSync(base, { recursive: true, force: true });
});

describe('omc tmp deep', () => {
  it('without --yes lists only the stale OMC temp directory and deletes nothing', () => {
    const jev = makeDir('omc-jev-abc', 30);
    const fresh = makeDir('omc-jev-new', 1);
    const other = makeDir('foo-old', 30);
    const real = makeDir('real-target', 30);
    const link = join(tmp, 'omc-ask-link');
    symlinkSync(real, link);

    const result = runTmpCommand('deep', { cwd: project });

    expect(result.exitCode).toBe(1);
    expect(listedPaths(result.output)).toEqual([jev]);
    expect(existsSync(jev)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(link)).toBe(true);
    expect(existsSync(real)).toBe(true);
  });

  it('with --yes deletes only the stale OMC temp directory and writes one log row', () => {
    const jev = makeDir('omc-jev-abc', 30);
    const fresh = makeDir('omc-jev-new', 1);
    const other = makeDir('foo-old', 30);
    const real = makeDir('real-target', 30);
    const link = join(tmp, 'omc-ask-link');
    symlinkSync(real, link);

    const result = runTmpCommand('deep', { cwd: project, yes: true });

    expect(result.exitCode).toBe(0);
    expect(existsSync(jev)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(link)).toBe(true);
    expect(existsSync(real)).toBe(true);
    const log = readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8').trim().split('\n');
    expect(log).toHaveLength(1);
    expect(log[0]).toContain(`DELETED ${jev}`);
  });

  it('lists and with --yes deletes tracked files above 500 MB and drops their rows', () => {
    const big = join(tmp, 'tmp_big.bin');
    writeFileSync(big, '');
    truncateSync(big, LARGE_BYTES);
    const small = join(tmp, 'tmp_small.txt');
    writeFileSync(small, 'x');
    runTmpCommand('track', { cwd: project, filePath: big, category: 'temp' });
    runTmpCommand('track', { cwd: project, filePath: small, category: 'temp' });

    const listed = runTmpCommand('deep', { cwd: project });
    expect(listed.exitCode).toBe(1);
    expect(listedPaths(listed.output)).toEqual([big]);
    expect(existsSync(big)).toBe(true);

    const done = runTmpCommand('deep', { cwd: project, yes: true });
    expect(done.exitCode).toBe(0);
    expect(existsSync(big)).toBe(false);
    expect(existsSync(small)).toBe(true);
    expect(listTempTracked(stateDir).map((entry) => entry.path)).toEqual([small]);
  });

  it('reports nothing to delete and exits 0 when no candidate exists', () => {
    makeDir('omc-jev-new', 1);

    const result = runTmpCommand('deep', { cwd: project });

    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('Nothing to delete.');
  });

  it('with --yes drops the row of a tracked large file that was replaced by a new inode, and keeps the new file', () => {
    const big = join(tmp, 'tmp_big.bin');
    writeFileSync(big, '');
    truncateSync(big, LARGE_BYTES);
    runTmpCommand('track', { cwd: project, filePath: big, category: 'temp' });
    // The replacement is created while the old file still exists, so it cannot reuse the old inode number.
    const replacement = join(tmp, 'tmp_big.new');
    writeFileSync(replacement, '');
    truncateSync(replacement, LARGE_BYTES);
    renameSync(replacement, big);

    const done = runTmpCommand('deep', { cwd: project, yes: true });

    expect(done.exitCode).toBe(1);
    expect(existsSync(big)).toBe(true);
    expect(listTempTracked(stateDir)).toEqual([]);
    expect(readFileSync(join(stateDir, TEMP_CLEANUP_LOG), 'utf8')).toContain(`DROPPED ${big} inode changed`);
  });

  it('without --yes lists no tracked file that --yes would only drop, and keeps its row', () => {
    const big = join(tmp, 'tmp_big.bin');
    writeFileSync(big, '');
    truncateSync(big, LARGE_BYTES);
    runTmpCommand('track', { cwd: project, filePath: big, category: 'temp' });
    const replacement = join(tmp, 'tmp_big.new');
    writeFileSync(replacement, '');
    truncateSync(replacement, LARGE_BYTES);
    renameSync(replacement, big);

    const listed = runTmpCommand('deep', { cwd: project });

    expect(listed.exitCode).toBe(0);
    expect(listed.output).toBe('Nothing to delete.');
    expect(listTempTracked(stateDir)).toHaveLength(1);
  });

  it('lists what was not deleted and exits 1 when part of the list is removed', () => {
    const stale = makeDir('omc-jev-stale', 48);
    const big = join(tmp, 'tmp_big.bin');
    writeFileSync(big, '');
    truncateSync(big, LARGE_BYTES);
    runTmpCommand('track', { cwd: project, filePath: big, category: 'temp' });
    // The replacement is created while the old file still exists, so it cannot reuse the old inode number.
    const replacement = join(tmp, 'tmp_big.new');
    writeFileSync(replacement, '');
    truncateSync(replacement, LARGE_BYTES);
    renameSync(replacement, big);

    const done = runTmpCommand('deep', { cwd: project, yes: true });

    expect(done.exitCode).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(done.output).toContain(`Deleted 1 item(s):\n  ${stale}\nNot deleted; see temp-cleanup.log:\n  ${big}`);
  });

  it.skipIf(process.platform === 'win32')('writes control characters in a listed path as escapes', () => {
    const esc = String.fromCharCode(27);
    const backslash = String.fromCharCode(92);
    makeDir(`omc-jev-${esc}[2J`, 48);

    const result = runTmpCommand('deep', { cwd: project });

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(`omc-jev-${backslash}x1b[2J`);
    expect(result.output).not.toContain(esc);
  });

  it('keeps a tracked file that shrank below 500 MB after it was listed', () => {
    const big = join(tmp, 'tmp_shrunk.bin');
    writeFileSync(big, '');
    truncateSync(big, LARGE_BYTES);
    runTmpCommand('track', { cwd: project, filePath: big, category: 'temp' });
    truncateSync(big, 10);

    const deleted = deleteDeepCandidates({ stateDir, dirs: [], files: [big] });

    expect(deleted).toEqual([]);
    expect(existsSync(big)).toBe(true);
    expect(listTempTracked(stateDir)).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('lists no stale OMC directory that another user owns', () => {
    const jev = makeDir('omc-jev-abc', 30);
    const uid = process.getuid?.() ?? 0;
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    try {
      const result = runTmpCommand('deep', { cwd: project });

      expect(result.output).toBe('Nothing to delete.');
      expect(existsSync(jev)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('omc tmp track', () => {
  it('writes one row for a file under the temp root and keeps a single row on repeat', () => {
    const file = join(tmp, 'x.tmp');
    writeFileSync(file, 'x');

    const first = runTmpCommand('track', { cwd: project, filePath: file, category: 'temp' });
    expect(first.exitCode).toBe(0);
    const rows = listTempTracked(stateDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ path: file, category: 'temp' });

    runTmpCommand('track', { cwd: project, filePath: file, category: 'temp' });
    expect(listTempTracked(stateDir)).toHaveLength(1);
  });

  it('uses the category the user gives instead of the file name', () => {
    const file = join(tmp, 'notes.md');
    writeFileSync(file, 'x');

    const result = runTmpCommand('track', { cwd: project, filePath: file, category: 'test' });

    expect(result.exitCode).toBe(0);
    expect(listTempTracked(stateDir)).toMatchObject([{ path: file, category: 'test' }]);
  });

  it('refuses a file outside os.tmpdir() with the rule name and writes no row', () => {
    const file = join(outside, 'a.py');
    writeFileSync(file, 'x');

    const result = runTmpCommand('track', { cwd: project, filePath: file, category: 'test' });

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('outside-temp-root');
    expect(listTempTracked(stateDir)).toEqual([]);
  });

  it('replaces the category of a tracked path that is tracked again', () => {
    const file = join(tmp, 'notes.md');
    writeFileSync(file, 'x');
    runTmpCommand('track', { cwd: project, filePath: file, category: 'temp' });

    const again = runTmpCommand('track', { cwd: project, filePath: file, category: 'test' });

    expect(again.exitCode).toBe(0);
    expect(again.output).toMatch(/^Updated /);
    expect(listTempTracked(stateDir)).toMatchObject([{ path: file, category: 'test' }]);
  });

  it('refreshes the inode of a tracked path whose file was recreated', () => {
    const file = join(tmp, 'again.tmp');
    writeFileSync(file, 'x');
    runTmpCommand('track', { cwd: project, filePath: file, category: 'temp' });
    const oldInode = listTempTracked(stateDir)[0].inode;
    // The replacement exists before it is renamed over the file, so it cannot reuse the old inode number.
    const replacement = join(tmp, 'again.new');
    writeFileSync(replacement, 'x');
    renameSync(replacement, file);

    runTmpCommand('track', { cwd: project, filePath: file, category: 'temp' });

    const rows = listTempTracked(stateDir);
    expect(rows).toHaveLength(1);
    expect(rows[0].inode).not.toBe(oldInode);
  });

  it('refuses a symlink and an unknown category, each with its rule name', () => {
    const target = join(tmp, 'real.tmp');
    writeFileSync(target, 'x');
    const link = join(tmp, 'link.tmp');
    symlinkSync(target, link);

    const viaLink = runTmpCommand('track', { cwd: project, filePath: link, category: 'temp' });
    expect(viaLink.exitCode).toBe(1);
    expect(viaLink.output).toContain('symlink');

    const badCategory = runTmpCommand('track', { cwd: project, filePath: target, category: 'keep' });
    expect(badCategory.exitCode).toBe(1);
    expect(badCategory.output).toContain('bad-category');

    expect(listTempTracked(stateDir)).toEqual([]);
  });
});
