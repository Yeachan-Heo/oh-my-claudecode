// Behaviour of scripts/lib/regular-file.mjs, the one read of a Jev file: only a regular file is read, a named pipe or a
// directory is refused without waiting for a writer, a link to a regular file is followed, and a refused descriptor is closed.
// The named pipe cases run in a child process with a timeout, so a read that waits for a writer ends the child, not the run.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openRegularFile, readRegularFile } from '../../scripts/lib/regular-file.mjs';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const MODULE_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'regular-file.mjs')).href;
const CHILD_TIMEOUT_MS = 30000;
const REFUSALS = 50;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'regular-file-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The error code that `read` throws, or undefined when it returns. */
function codeOf(read: () => unknown): string | undefined {
  try {
    read();
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
}

/** The open descriptors of this process, counted from /proc/self/fd (Linux only). */
const openDescriptors = (): number => readdirSync('/proc/self/fd').length;

describe('regular-file: only a regular file is read', () => {
  it('reads the text of a regular file', () => {
    const file = join(dir, 'settings.json');
    writeFileSync(file, '{"env":{}}');
    expect(readRegularFile(file)).toBe('{"env":{}}');
  });

  it('fails with ENOENT for a missing path, as the open does', () => {
    expect(codeOf(() => openRegularFile(join(dir, 'missing')))).toBe('ENOENT');
  });

  it.skipIf(process.platform === 'win32')('refuses a directory with ENOTREG', () => {
    expect(codeOf(() => openRegularFile(dir))).toBe('ENOTREG');
    expect(codeOf(() => readRegularFile(dir))).toBe('ENOTREG');
  });

  it.skipIf(process.platform === 'win32')('follows a link to a regular file: the target decides', () => {
    const target = join(dir, 'target.jsonl');
    const link = join(dir, 'link.jsonl');
    writeFileSync(target, 'row\n');
    symlinkSync(target, link);
    expect(readRegularFile(link)).toBe('row\n');
  });

  it.skipIf(process.platform !== 'linux')('closes the descriptor of each refused directory: the open descriptors are as many after the refusals', () => {
    const before = openDescriptors();
    for (let i = 0; i < REFUSALS; i += 1) expect(codeOf(() => openRegularFile(dir))).toBe('ENOTREG');
    expect(openDescriptors()).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('refuses a named pipe with ENOTREG without waiting for a writer, and closes its descriptor', () => {
    const fifo = join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    const script = [
      `const { openRegularFile, readRegularFile } = await import(${JSON.stringify(MODULE_URL)});`,
      `const { existsSync, readdirSync } = await import('node:fs');`,
      `const count = () => (existsSync('/proc/self/fd') ? readdirSync('/proc/self/fd').length : 0);`,
      `const code = (read) => { try { read(); return undefined; } catch (error) { return error.code; } };`,
      `const before = count();`,
      `const refusals = [];`,
      `for (let i = 0; i < ${REFUSALS}; i += 1) refusals.push(code(() => openRegularFile(${JSON.stringify(fifo)})));`,
      `const after = count();`,
      `const readCode = code(() => readRegularFile(${JSON.stringify(fifo)}));`,
      `process.stdout.write(JSON.stringify({ refusals: [...new Set(refusals)], readCode, before, after }));`,
    ].join('\n');
    const run = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
    expect(run.status, `the refusals return (a read that waits for a writer never ends): ${run.error?.message ?? run.stderr}`).toBe(0);
    const result = JSON.parse(run.stdout);
    expect(result.refusals).toEqual(['ENOTREG']);
    expect(result.readCode).toBe('ENOTREG');
    expect(result.after).toBe(result.before);
  });
});
