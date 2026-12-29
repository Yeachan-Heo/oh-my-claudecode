import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, lutimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// scripts/lib/compile-cache.mjs: SessionStart removes the old entries of ~/.omc/compile-cache, once a day. Every call runs in a child
// process with HOME in a temp dir and an environment built from scratch, so the real home and the test runner's variables never count.

const REPO_ROOT = join(__dirname, '..', '..');
const MODULE_URL = pathToFileURL(join(REPO_ROOT, 'scripts', 'lib', 'compile-cache.mjs')).href;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.now();

describe('compile-cache retention (scripts/lib/compile-cache.mjs)', () => {
  let root: string;
  let home: string;
  let cache: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-compile-cache-prune-'));
    home = join(root, 'home');
    mkdirSync(home);
    cache = join(home, '.omc', 'compile-cache');
    mkdirSync(cache, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // A file whose age is `days` days, as its modification time.
  function file(path: string, days: number, text = 'x') {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
    const t = (Date.now() - days * DAY_MS) / 1000;
    utimesSync(path, t, t);
    return path;
  }

  function ageDir(path: string, days: number) {
    const t = (Date.now() - days * DAY_MS) / 1000;
    utimesSync(path, t, t);
  }

  // The results of pruneCompileCache for each `now`, in order, in one child process.
  function prune(nows: number[], env: Record<string, string> = {}) {
    const source = `import { pruneCompileCache } from ${JSON.stringify(MODULE_URL)};\n`
      + `process.stdout.write(JSON.stringify(${JSON.stringify(nows)}.map((now) => pruneCompileCache(now))));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      encoding: 'utf8',
      timeout: 20000,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...env },
    });
    return {
      status: r.status,
      stdout: r.stdout,
      stderr: r.stderr,
      counts: r.status === 0 ? (JSON.parse(r.stdout) as number[]) : null,
    };
  }

  it('removes the files older than 30 days and the subdirectories they leave empty; keeps fresh files and the directory itself', () => {
    const stale = file(join(cache, 'v22.24.0-x64-abc-0', 'old.bin'), 40);
    const fresh = file(join(cache, 'v22.24.0-x64-abc-0', 'new.bin'), 1);
    const emptied = file(join(cache, 'v20-emptied', 'x.bin'), 40);
    ageDir(join(cache, 'v20-emptied'), 40);
    const emptyOld = join(cache, 'v18-empty');
    mkdirSync(emptyOld);
    ageDir(emptyOld, 40);
    const staleOnly = file(join(cache, 'v24-stale', 'y.bin'), 31);
    ageDir(join(cache, 'v24-stale'), 31);

    const run = prune([NOW]);
    expect(run.status).toBe(0);
    expect(run.counts).toEqual([3]);
    expect(run.stderr).toBe('');
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(emptied)).toBe(false);
    expect(existsSync(join(cache, 'v20-emptied'))).toBe(false);
    expect(existsSync(emptyOld)).toBe(false);
    expect(existsSync(staleOnly)).toBe(false);
    expect(existsSync(join(cache, 'v24-stale'))).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(join(cache, 'v22.24.0-x64-abc-0'))).toBe(true);
    expect(existsSync(cache)).toBe(true);
    expect(existsSync(join(cache, '.swept'))).toBe(true);
  });

  it('a second run the same day removes nothing; a run a day or more later sweeps again', () => {
    file(join(cache, 'v22', 'a.bin'), 40);
    expect(prune([NOW]).counts).toEqual([1]);

    const later = file(join(cache, 'v22', 'b.bin'), 40);
    expect(prune([NOW, NOW + DAY_MS * 2]).counts).toEqual([0, 1]);
    expect(existsSync(later)).toBe(false);
  });

  it('a link inside the directory is removed as a link; the file or directory it points to is not touched', () => {
    const outside = join(root, 'outside');
    const target = file(join(outside, 'keep.bin'), 40, 'keep');
    const targetDir = file(join(outside, 'dir', 'deep.bin'), 40, 'deep');
    const linkFile = join(cache, 'v22', 'link.bin');
    mkdirSync(join(cache, 'v22'));
    symlinkSync(target, linkFile);
    lutimesSync(linkFile, (Date.now() - 40 * DAY_MS) / 1000, (Date.now() - 40 * DAY_MS) / 1000);
    const linkDir = join(cache, 'v24-link');
    symlinkSync(join(outside, 'dir'), linkDir);
    lutimesSync(linkDir, (Date.now() - 40 * DAY_MS) / 1000, (Date.now() - 40 * DAY_MS) / 1000);

    const run = prune([NOW]);
    expect(run.status).toBe(0);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('keep');
    expect(existsSync(targetDir)).toBe(true);
    expect(readFileSync(targetDir, 'utf8')).toBe('deep');
    expect(() => lstatSync(linkFile)).toThrow();
    expect(() => lstatSync(linkDir)).toThrow();
  });

  it('a link in place of the compile-cache directory is not followed: nothing is removed behind it', () => {
    const outside = join(root, 'outside-cache');
    const old = file(join(outside, 'old.bin'), 40);
    rmSync(cache, { recursive: true, force: true });
    symlinkSync(outside, cache);

    const run = prune([NOW]);
    expect(run.status).toBe(0);
    expect(run.counts).toEqual([0]);
    expect(existsSync(old)).toBe(true);
    expect(lstatSync(cache).isSymbolicLink()).toBe(true);
  });

  it('a marker that is a link is replaced by a regular file; the link target is not written', () => {
    const outside = join(root, 'outside-marker.txt');
    writeFileSync(outside, 'before');
    const t = (Date.now() - 40 * DAY_MS) / 1000;
    utimesSync(outside, t, t);
    symlinkSync(outside, join(cache, '.swept'));

    const run = prune([NOW]);
    expect(run.status).toBe(0);
    expect(run.counts).toEqual([0]);
    expect(lstatSync(join(cache, '.swept')).isFile()).toBe(true);
    expect(readFileSync(outside, 'utf8')).toBe('before');
  });

  it('the directory the user names in NODE_COMPILE_CACHE is not touched', () => {
    const userDir = join(root, 'user-cache');
    const userFile = file(join(userDir, 'v22', 'mine.bin'), 40, 'mine');
    const defaultOld = file(join(cache, 'v22', 'old.bin'), 40);

    const run = prune([NOW], { NODE_COMPILE_CACHE: userDir });
    expect(run.status).toBe(0);
    expect(run.counts).toEqual([1]);
    expect(existsSync(userFile)).toBe(true);
    expect(readFileSync(userFile, 'utf8')).toBe('mine');
    expect(existsSync(defaultOld)).toBe(false);
  });

  it('a user directory inside the default one is skipped whole; the rest of the default is swept', () => {
    const userDir = join(cache, 'mine');
    const userFile = file(join(userDir, 'v22', 'mine.bin'), 40, 'mine');
    const defaultOld = file(join(cache, 'v22', 'old.bin'), 40);

    const run = prune([NOW], { NODE_COMPILE_CACHE: userDir });
    expect(run.status).toBe(0);
    expect(run.counts).toEqual([1]);
    expect(existsSync(userFile)).toBe(true);
    expect(existsSync(join(userDir, 'v22'))).toBe(true);
    expect(existsSync(defaultOld)).toBe(false);
  });

  it('a user value equal to the default directory is the default: it is swept', () => {
    const old = file(join(cache, 'v22', 'old.bin'), 40);

    const run = prune([NOW], { NODE_COMPILE_CACHE: cache });
    expect(run.counts).toEqual([1]);
    expect(existsSync(old)).toBe(false);
  });

  it('with no compile-cache directory nothing is created', () => {
    rmSync(join(home, '.omc'), { recursive: true, force: true });

    const run = prune([NOW]);
    expect(run.status).toBe(0);
    expect(run.counts).toEqual([0]);
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });

  it('a failure is silent: no output, exit 0, nothing removed', () => {
    rmSync(join(home, '.omc'), { recursive: true, force: true });
    writeFileSync(join(home, '.omc'), 'not a directory');

    const run = prune([NOW]);
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.counts).toEqual([0]);
    expect(readdirSync(home)).toEqual(['.omc']);
  });
});
