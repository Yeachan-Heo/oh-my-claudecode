import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { diagnoseBinary, doctorBinaryCommand, PYGHIDRA_PROBE_SCRIPT, type ProbeRun } from '../commands/doctor-binary.js';

let install = '';
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-doctor-binary-'));
  install = join(root, 'ghidra');
  mkdirSync(join(install, 'support'), { recursive: true });
  writeFileSync(join(install, 'support', 'analyzeHeadless'), '#!/bin/sh\n');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A probe that answers from a table of "command arg" lines and records each call. */
function probe(answers: Record<string, boolean>): { run: ProbeRun; calls: string[] } {
  const calls: string[] = [];
  const run: ProbeRun = async (command, args) => {
    const key = [command, ...args].join(' ');
    calls.push(key);
    return answers[key] ?? false;
  };
  return { run, calls };
}

const ALL_FOUND = {
  'javac -version': true,
  [`python3 -c ${PYGHIDRA_PROBE_SCRIPT}`]: true,
};

describe('omc doctor binary checks', () => {
  it('passes the three checks when Ghidra, the JDK and pyghidra are found', async () => {
    const { run } = probe(ALL_FOUND);
    const checks = await diagnoseBinary({ GHIDRA_INSTALL_DIR: install }, run);
    expect(checks.map((check) => check.id)).toEqual(['ghidra', 'jdk', 'pyghidra']);
    expect(checks.every((check) => check.ok)).toBe(true);
  });

  it('fails the Ghidra check when GHIDRA_INSTALL_DIR is not set', async () => {
    const { run } = probe(ALL_FOUND);
    const [ghidra] = await diagnoseBinary({}, run);
    expect(ghidra.ok).toBe(false);
    expect(ghidra.message).toContain('GHIDRA_INSTALL_DIR');
  });

  it('fails the Ghidra check when the directory has no analyzeHeadless launcher', async () => {
    const { run } = probe(ALL_FOUND);
    const [ghidra] = await diagnoseBinary({ GHIDRA_INSTALL_DIR: root }, run);
    expect(ghidra.ok).toBe(false);
    expect(ghidra.message).toContain('support/analyzeHeadless');
  });

  it('asks javac for its version as the JDK check and fails when it does not run', async () => {
    const { run, calls } = probe({ [`python3 -c ${PYGHIDRA_PROBE_SCRIPT}`]: true });
    const checks = await diagnoseBinary({ GHIDRA_INSTALL_DIR: install }, run);
    expect(calls).toContain('javac -version');
    expect(checks[1].ok).toBe(false);
    expect(checks[2].ok).toBe(true);
  });

  it('fails the pyghidra check when pyghidra cannot be imported', async () => {
    const { run } = probe({ 'javac -version': true });
    const checks = await diagnoseBinary({ GHIDRA_INSTALL_DIR: install }, run);
    expect(checks[2].ok).toBe(false);
    expect(checks[2].message).toContain('pyghidra');
  });

  it('gives the pyghidra probe a PYTHONPATH of its non-empty absolute entries only', async () => {
    const project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'pyghidra.py'), '');
    const seen: Array<{ key: string; env?: NodeJS.ProcessEnv }> = [];
    const run: ProbeRun = async (command, args, env) => {
      seen.push({ key: [command, ...args].join(' '), env });
      return true;
    };
    await diagnoseBinary({ GHIDRA_INSTALL_DIR: install, PYTHONPATH: ['', 'relative', project].join(delimiter) }, run);
    const pyghidra = seen.find((call) => call.key === `python3 -c ${PYGHIDRA_PROBE_SCRIPT}`);
    expect(pyghidra?.env?.PYTHONPATH).toBe(project);
  });

  it('drops PYTHONPATH from the pyghidra probe when no entry is an absolute path', async () => {
    const seen: Array<{ key: string; env?: NodeJS.ProcessEnv }> = [];
    const run: ProbeRun = async (command, args, env) => {
      seen.push({ key: [command, ...args].join(' '), env });
      return true;
    };
    await diagnoseBinary({ GHIDRA_INSTALL_DIR: install, PYTHONPATH: ['', 'relative'].join(delimiter) }, run);
    const pyghidra = seen.find((call) => call.key === `python3 -c ${PYGHIDRA_PROBE_SCRIPT}`);
    expect(pyghidra?.env).toBeDefined();
    expect('PYTHONPATH' in (pyghidra?.env ?? {})).toBe(false);
  });
});

describe('omc doctor binary exit code', () => {
  it('exits 0 when every check passes', async () => {
    const { run } = probe(ALL_FOUND);
    await expect(doctorBinaryCommand({}, { GHIDRA_INSTALL_DIR: install }, run)).resolves.toBe(0);
  });

  it('exits 1 when a check fails', async () => {
    const { run } = probe(ALL_FOUND);
    await expect(doctorBinaryCommand({ json: true }, {}, run)).resolves.toBe(1);
  });
});
