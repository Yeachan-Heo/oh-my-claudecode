import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diagnoseBinary, runProbe } from '../cli/commands/doctor-binary.js';

describe.skipIf(process.platform === 'win32')('omc doctor binary probes', () => {
  let work = '';
  let project = '';
  let marker = '';
  let savedPath = '';
  let savedCwd = '';
  let savedTmpdir: string | undefined;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'omc-doctor-pyghidra-'));
    // Importing a planted pyghidra.py writes the marker file. One copy sits in the project (the probe's working
    // directory) and one in the shared temporary directory, where a probe started there would import it.
    marker = join(work, 'imported.txt');
    const planted = `open(${JSON.stringify(marker)}, 'w').close()\n`;
    project = join(work, 'foreign-repo');
    mkdirSync(project);
    writeFileSync(join(project, 'pyghidra.py'), planted);
    const shared = join(work, 'shared-tmp');
    mkdirSync(shared);
    writeFileSync(join(shared, 'pyghidra.py'), planted);
    savedTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = shared;
    // javac stand-in on PATH; python3 is the real interpreter.
    const bin = join(work, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'javac'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'javac'), 0o755);
    savedPath = process.env.PATH ?? '';
    savedCwd = process.cwd();
    process.env.PATH = `${bin}${delimiter}${savedPath}`;
    process.chdir(project);
  });

  afterEach(() => {
    process.chdir(savedCwd);
    process.env.PATH = savedPath;
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
    rmSync(work, { recursive: true, force: true });
  });

  it('the pyghidra check does not import a pyghidra.py from the working directory or the temporary directory', async () => {
    await diagnoseBinary({}, runProbe);

    expect(existsSync(marker)).toBe(false);
  });
});
