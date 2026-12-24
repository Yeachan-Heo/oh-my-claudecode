import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTmpCommand } from '../commands/tmp.js';

// The mnt-drive rule looks at the real path of a file. A Linux runner has no /mnt/c, so for this file only, a real path
// under the temp root is reported as the same path under /mnt/c/Temp. Everything else goes to the real filesystem.
const mapping = vi.hoisted(() => ({ from: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    realpathSync: ((path: string, options?: unknown) => {
      const text = String(path);
      // recordTempFile realpaths the temp root, then checkTempFile realpaths it again: a path already under /mnt/c/Temp is returned as it is.
      if (text.startsWith('/mnt/c/Temp')) return text;
      if (mapping.from !== '' && text.startsWith(mapping.from)) return `/mnt/c/Temp${text.slice(mapping.from.length)}`;
      return (actual.realpathSync as (p: string, o?: unknown) => string)(path, options);
    }) as unknown as typeof actual.realpathSync,
  };
});

let base: string;
let tmp: string;
let project: string;
let savedTmpdir: string | undefined;

const savedTempVars: Record<string, string | undefined> = {};

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'omc-tmp-mnt-'));
  tmp = join(base, 'tmp');
  project = join(base, 'project');
  savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  for (const name of ['TEMP', 'TMP']) {
    savedTempVars[name] = process.env[name];
    process.env[name] = tmp;
  }
  mkdirSync(tmp);
  mkdirSync(project);
  mapping.from = tmp;
});

afterEach(() => {
  mapping.from = '';
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  for (const name of ['TEMP', 'TMP']) {
    if (savedTempVars[name] === undefined) delete process.env[name];
    else process.env[name] = savedTempVars[name];
  }
  rmSync(base, { recursive: true, force: true });
});

describe('omc tmp track on a Windows drive mount', () => {
  it('refuses a file whose real path is under /mnt/<letter> with the mnt-drive rule', () => {
    const file = join(tmp, 'tmp_scratch.txt');
    writeFileSync(file, 'x');

    const result = runTmpCommand('track', { cwd: project, filePath: file, category: 'temp' });

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('mnt-drive');
    // A directory that is not a git project shares one state root, so the check is for this file only.
    expect(runTmpCommand('status', { cwd: project }).output).not.toContain('tmp_scratch.txt');
  });
});
