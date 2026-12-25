import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diagnoseBinary, runProbe } from '../../cli/commands/doctor-binary.js';

describe.skipIf(process.platform === 'win32')('omc doctor binary probes', () => {
  let work = '';
  let project = '';
  let probeCwdFile = '';
  let savedPath = '';
  let savedCwd = '';

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'omc-repro-doctor-'));
    // A foreign repository: its pyghidra.py would be imported by a python3 that starts in this directory.
    project = join(work, 'foreign-repo');
    mkdirSync(project);
    writeFileSync(join(project, 'pyghidra.py'), 'raise SystemExit(0)\n');
    // Stand-ins on PATH: python3 records its arguments and PYTHONPATH; javac only exits 0.
    const bin = join(work, 'bin');
    mkdirSync(bin);
    probeCwdFile = join(work, 'probe-cwd.txt');
    writeFileSync(join(bin, 'python3'), `#!/bin/sh\n{ printf '%s\n' "$@"; echo "PYTHONPATH=$PYTHONPATH"; } > '${probeCwdFile}'\nexit 0\n`);
    writeFileSync(join(bin, 'javac'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'python3'), 0o755);
    chmodSync(join(bin, 'javac'), 0o755);
    savedPath = process.env.PATH ?? '';
    savedCwd = process.cwd();
    process.env.PATH = `${bin}${delimiter}${savedPath}`;
    process.chdir(project);
  });

  afterEach(() => {
    process.chdir(savedCwd);
    process.env.PATH = savedPath;
    rmSync(work, { recursive: true, force: true });
  });

  it('[D00177] the pyghidra check runs python3 outside the project directory', async () => {
    // The probe needs the caller's PATH to find the python3 stub; an env without PATH runs the real python3.
    await diagnoseBinary({ ...process.env, PYTHONPATH: '' }, runProbe);

    expect(existsSync(probeCwdFile)).toBe(true);
    const recorded = readFileSync(probeCwdFile, 'utf8');
    // The probe runs a script with a sys.path filter and an empty PYTHONPATH, not a python3 started in the project.
    expect(recorded).toContain('sys.path');
    expect(recorded).toMatch(/^PYTHONPATH=$/m);
  });
});
