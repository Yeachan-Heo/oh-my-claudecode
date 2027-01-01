/**
 * Tests of the shared file helpers of the remote host and of isRemoteHostFile. Each test runs in a temporary directory. Symlink cases
 * are skipped on Windows, where creating links needs a privilege the test does not ask for.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteError } from '../../../scripts/lib/remote-runs.mjs';
import { fileVersion, isWirePath, resolveInside, sha256Of, sha256OfFile, writeJsonAtomic } from '../remote-files.js';
import { isRemoteHostFile } from '../remote-protocol.js';

const WORKER = 'w1';
const SKIP_LINKS = process.platform === 'win32';

let base: string;
let area: string;
let outside: string;

function errorOf(operation: () => unknown): RemoteError {
  try {
    operation();
  } catch (error) {
    if (error instanceof RemoteError) return error;
    throw error;
  }
  throw new Error('the operation did not fail');
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-files-')));
  area = join(base, 'area');
  outside = join(base, 'outside');
  mkdirSync(area);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'outside\n');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('isWirePath', () => {
  it.each(['a', 'a.b-c_d', 'workers/w1/files/out/a.pdf'])('accepts %s', (path) => {
    expect(isWirePath(path)).toBe(true);
  });

  it.each(['', '../x', '/x', 'a//b', 'a/', 'a/./b', 'C:x', 'a\\b', 'a\0b'])('refuses %j', (path) => {
    expect(isWirePath(path)).toBe(false);
  });
});

describe('resolveInside', () => {
  it('resolves a path that does not exist yet, without creating it', () => {
    expect(resolveInside(area, 'sub/new.txt')).toBe(join(area, 'sub', 'new.txt'));
    expect(existsSync(join(area, 'sub'))).toBe(false);
  });

  it('resolves an existing file inside the area', () => {
    writeFileSync(join(area, 'a.txt'), 'a');
    expect(resolveInside(area, 'a.txt')).toBe(join(area, 'a.txt'));
  });

  it.each(['../outside/secret.txt', '/x', 'a//b', 'C:x', 'a\\b'])('refuses %j with bad_request and creates nothing', (path) => {
    const error = errorOf(() => resolveInside(area, path));
    expect(error.code).toBe('bad_request');
    expect(readdirSync(area)).toEqual([]);
    expect(readdirSync(base).sort()).toEqual(['area', 'outside']);
  });

  it.skipIf(SKIP_LINKS)('refuses a directory link that leads outside the area', () => {
    symlinkSync(outside, join(area, 'out-link'));
    expect(errorOf(() => resolveInside(area, 'out-link/secret.txt')).code).toBe('bad_request');
    expect(errorOf(() => resolveInside(area, 'out-link/new.txt')).code).toBe('bad_request');
  });

  it.skipIf(SKIP_LINKS)('refuses a file link, even one that leads inside the area', () => {
    writeFileSync(join(area, 'a.txt'), 'a');
    symlinkSync(join(area, 'a.txt'), join(area, 'inner-link'));
    symlinkSync(join(outside, 'secret.txt'), join(area, 'outer-link'));
    expect(errorOf(() => resolveInside(area, 'inner-link')).code).toBe('bad_request');
    expect(errorOf(() => resolveInside(area, 'outer-link')).code).toBe('bad_request');
  });

  it('refuses a path whose part is a file', () => {
    writeFileSync(join(area, 'f'), 'x');
    expect(errorOf(() => resolveInside(area, 'f/x')).code).toBe('bad_request');
  });
});

describe('sha256', () => {
  it('reads a file in pieces to the same digest as the bytes in memory', () => {
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 17, 0xff);
    const path = join(area, 'big.bin');
    writeFileSync(path, bytes);
    const expected = createHash('sha256').update(bytes).digest('hex');
    expect(sha256Of(bytes)).toBe(expected);
    expect(sha256OfFile(path)).toBe(expected);
  });
});

describe('fileVersion', () => {
  it('is null when nothing is there', () => {
    expect(fileVersion(join(area, 'missing.txt'))).toBeNull();
  });

  it('is the sha256 of a file, and changes with its content', () => {
    const path = join(area, 'a.txt');
    writeFileSync(path, 'one');
    const first = fileVersion(path);
    expect(first).toBe(sha256Of('one'));
    writeFileSync(path, 'two');
    expect(fileVersion(path)).not.toBe(first);
  });

  it.skipIf(SKIP_LINKS)('versions a link by its target text, without following it', () => {
    const target = join(outside, 'secret.txt');
    const link = join(area, 'link');
    symlinkSync(target, link);
    expect(fileVersion(link)).toBe(sha256Of(`link:${target}`));
  });

  it('refuses a directory', () => {
    mkdirSync(join(area, 'dir'));
    expect(errorOf(() => fileVersion(join(area, 'dir'))).code).toBe('not_a_file');
  });
});

describe('writeJsonAtomic', () => {
  it('writes the JSON text with a trailing newline and leaves no temporary file', () => {
    const path = join(area, 'state.json');
    writeJsonAtomic(path, { a: 1 });
    expect(readFileSync(path, 'utf8')).toBe('{\n  "a": 1\n}\n');
    expect(readdirSync(area)).toEqual(['state.json']);
  });

  it.skipIf(process.platform === 'win32')('writes the file with mode 0600', () => {
    const path = join(area, 'state.json');
    writeJsonAtomic(path, {});
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe('isRemoteHostFile', () => {
  it.each([
    `workers/${WORKER}/.ready`,
    `workers/${WORKER}/status.json`,
    `workers/${WORKER}/heartbeat.json`,
    `workers/${WORKER}/shutdown-ack.json`,
    `workers/${WORKER}/verdict.json`,
    `workers/${WORKER}/verdict-t1-a1.json`,
    `workers/${WORKER}/provider-session.json`,
    `workers/${WORKER}/provider-failure.json`,
    `workers/${WORKER}/provider-state.json`,
    `workers/${WORKER}/files/out/a.pdf`,
  ])('takes %s', (path) => {
    expect(isRemoteHostFile(WORKER, path)).toBe(true);
  });

  it.each([
    'tasks/task-1.json',
    `workers/${WORKER}/tasks/task-1.json`,
    `workers/${WORKER}/files/in/a.pdf`,
    `workers/${WORKER}/files/out/`,
    `workers/${WORKER}/verdict-only.txt`,
    'workers/w2/status.json',
    'workers/w10/status.json',
  ])('refuses %s', (path) => {
    expect(isRemoteHostFile(WORKER, path)).toBe(false);
  });
});
