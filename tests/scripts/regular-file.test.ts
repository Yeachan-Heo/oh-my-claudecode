// Behaviour of scripts/lib/regular-file.mjs, the one read of a Jev file: only a regular file is read, a named pipe or a
// directory is refused without waiting for a writer, a link to a regular file is followed, and a refused descriptor is closed.
// The named pipe cases run in a child process with a timeout, so a read that waits for a writer ends the child, not the run.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendRegularFile, openRegularFile, readRegularFile, writeRegularFile } from '../../scripts/lib/regular-file.mjs';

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

/**
 * The code that openRegularFile throws for `target` when its open is refused with `code` (a patched openSync, in a child process so the
 * patch stays out of this run), or 'opened' when it returns. The refusal happens in place of the system call, so nothing can wait.
 */
function codeWhenOpenRefused(target: string, code: string): string {
  const script = [
    `import fs from 'node:fs';`,
    `import { syncBuiltinESMExports } from 'node:module';`,
    `const open = fs.openSync;`,
    `fs.openSync = function (p, ...rest) { if (String(p) === ${JSON.stringify(target)}) throw Object.assign(new Error(${JSON.stringify(code)}), { code: ${JSON.stringify(code)} }); return open.call(this, p, ...rest); };`,
    `syncBuiltinESMExports();`,
    `const { openRegularFile } = await import(${JSON.stringify(MODULE_URL)});`,
    `let result;`,
    `try { openRegularFile(${JSON.stringify(target)}); result = 'opened'; } catch (error) { result = error.code; }`,
    `process.stdout.write(result);`,
  ].join('\n');
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  if (run.status !== 0) throw new Error(`the child failed: ${run.error?.message ?? run.stderr}`);
  return run.stdout;
}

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
  it.skipIf(process.platform === 'win32')('a link to a device whose open is refused (ENXIO) is refused as not regular (ENOTREG)', () => {
    const link = join(dir, 'device-link');
    symlinkSync('/dev/null', link);
    expect(codeWhenOpenRefused(link, 'ENXIO')).toBe('ENOTREG');
  });

  it.skipIf(process.platform === 'win32')('a regular file whose open is refused (EACCES) keeps its code: EACCES, not ENOTREG', () => {
    const file = join(dir, 'locked.json');
    writeFileSync(file, '{}');
    expect(codeWhenOpenRefused(file, 'EACCES')).toBe('EACCES');
  });

  it.skipIf(process.platform === 'win32')('a link that leads nowhere is refused with ENOENT, as the open does', () => {
    const link = join(dir, 'dangling');
    symlinkSync(join(dir, 'missing'), link);
    expect(codeOf(() => openRegularFile(link))).toBe('ENOENT');
  });
});

describe('regular-file: the write variants touch only a regular file', () => {
  it('appends to an existing regular file', () => {
    const file = join(dir, 'rpm-202612071200');
    writeFileSync(file, 'first\n', 'utf8');
    appendRegularFile(file, 'second\n', 0o600);
    expect(readFileSync(file, 'utf8')).toBe('first\nsecond\n');
  });

  it.skipIf(process.platform === 'win32')('creates a missing file with the given mode, and appends to it afterwards', () => {
    const file = join(dir, 'noresp-202612071200');
    appendRegularFile(file, 'one\n', 0o600);
    appendRegularFile(file, 'two\n', 0o600);
    expect(readFileSync(file, 'utf8')).toBe('one\ntwo\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('replaces the whole content of a regular file', () => {
    const file = join(dir, 'breaker.json');
    writeFileSync(file, '{"until":1234567890123,"reason":"an earlier and longer reason"}', 'utf8');
    writeRegularFile(file, '{}', 0o600);
    expect(readFileSync(file, 'utf8')).toBe('{}');
  });

  it.skipIf(process.platform === 'win32')('refuses a directory with EISDIR and writes nothing into it', () => {
    expect(codeOf(() => appendRegularFile(dir, 'x\n'))).toBe('EISDIR');
    expect(codeOf(() => writeRegularFile(dir, 'x'))).toBe('EISDIR');
    expect(readdirSync(dir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('refuses a device with ENOTREG before anything is written to it', () => {
    expect(codeOf(() => appendRegularFile('/dev/null', 'x\n'))).toBe('ENOTREG');
    expect(codeOf(() => writeRegularFile('/dev/null', 'x'))).toBe('ENOTREG');
  });

  it.skipIf(process.platform === 'win32')('follows a link to a regular file: the target receives the text', () => {
    const target = join(dir, 'target.jsonl');
    const link = join(dir, 'link.jsonl');
    writeFileSync(target, 'row\n', 'utf8');
    symlinkSync(target, link);
    appendRegularFile(link, 'row two\n');
    expect(readFileSync(target, 'utf8')).toBe('row\nrow two\n');
  });

  it.skipIf(process.platform !== 'linux')('closes the descriptor of each refused write: the open descriptors are as many after the refusals', () => {
    const before = openDescriptors();
    for (let i = 0; i < REFUSALS; i += 1) expect(codeOf(() => appendRegularFile('/dev/null', 'x\n'))).toBe('ENOTREG');
    expect(openDescriptors()).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('a named pipe with no reader is refused at once with ENXIO by both write variants, and stays empty', () => {
    const fifo = join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    const script = [
      `const { appendRegularFile, writeRegularFile } = await import(${JSON.stringify(MODULE_URL)});`,
      `const { lstatSync } = await import('node:fs');`,
      `const code = (write) => { try { write(); return undefined; } catch (error) { return error.code; } };`,
      `const fifo = ${JSON.stringify(fifo)};`,
      `const appended = code(() => appendRegularFile(fifo, ${JSON.stringify('x\n')}));`,
      `const replaced = code(() => writeRegularFile(fifo, 'x'));`,
      `process.stdout.write(JSON.stringify({ appended, replaced, fifo: lstatSync(fifo).isFIFO() }));`,
    ].join('\n');
    const run = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
    expect(run.status, `the writes return (a write that waits for a reader never ends): ${run.error?.message ?? run.stderr}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ appended: 'ENXIO', replaced: 'ENXIO', fifo: true });
  });
});
