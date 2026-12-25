/**
 * `omc doctor binary`: checks what the binary tools need: a Ghidra install (GHIDRA_INSTALL_DIR), a JDK (javac) and pyghidra.
 * It runs only these checks; no binary is analyzed. The exit code is 1 when a check fails.
 */

import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { delimiter, isAbsolute, join } from 'path';

export interface BinaryCheck {
  id: 'ghidra' | 'jdk' | 'pyghidra';
  ok: boolean;
  message: string;
}

/** Runs a command with its arguments, in env when given; true when it exits with status 0. */
export type ProbeRun = (command: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<boolean>;

const PROBE_TIMEOUT_MS = 30_000;

export const runProbe: ProbeRun = (command, args, env) =>
  new Promise((resolve) => {
    execFile(command, args, { env, timeout: PROBE_TIMEOUT_MS, windowsHide: true }, (error) => resolve(error === null));
  });

/**
 * The pyghidra check's program. `python3 -c` puts the working directory ('') on sys.path; dropping it keeps a
 * repository's pyghidra.py from being imported.
 */
export const PYGHIDRA_PROBE_SCRIPT = 'import sys; sys.path[:] = [p for p in sys.path if p]; import pyghidra';

/**
 * The pyghidra probe's environment: PYTHONPATH keeps only its non-empty absolute entries. An empty entry makes python3
 * put the working directory on sys.path again, so the script alone does not keep a repository's pyghidra.py out.
 */
function probeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  delete childEnv.PYTHONPATH;
  const entries = (env.PYTHONPATH ?? '').split(delimiter).filter((entry) => entry !== '' && isAbsolute(entry));
  if (entries.length > 0) childEnv.PYTHONPATH = entries.join(delimiter);
  return childEnv;
}

/** The three checks, in order: Ghidra, the JDK, pyghidra. */
export async function diagnoseBinary(env: NodeJS.ProcessEnv, run: ProbeRun = runProbe): Promise<BinaryCheck[]> {
  const dir = env.GHIDRA_INSTALL_DIR?.trim();
  let ghidra: BinaryCheck;
  if (!dir) {
    ghidra = { id: 'ghidra', ok: false, message: 'GHIDRA_INSTALL_DIR is not set: set it to a Ghidra install directory' };
  } else if (!existsSync(join(dir, 'support', 'analyzeHeadless'))) {
    ghidra = { id: 'ghidra', ok: false, message: `${dir} is not a Ghidra install (support/analyzeHeadless is missing)` };
  } else {
    ghidra = { id: 'ghidra', ok: true, message: `Ghidra install found: ${dir}` };
  }
  const jdkOk = await run('javac', ['-version']);
  const jdk: BinaryCheck = jdkOk
    ? { id: 'jdk', ok: true, message: 'javac runs' }
    : { id: 'jdk', ok: false, message: 'javac did not run: install a JDK (Ghidra needs JDK 17 or later)' };
  const pyghidraOk = await run('python3', ['-c', PYGHIDRA_PROBE_SCRIPT], probeEnv(env));
  const pyghidra: BinaryCheck = pyghidraOk
    ? { id: 'pyghidra', ok: true, message: 'pyghidra imports' }
    : { id: 'pyghidra', ok: false, message: 'pyghidra cannot be imported: install it for python3 (pip install pyghidra)' };
  return [ghidra, jdk, pyghidra];
}

/** `omc doctor binary`: prints the checks and returns the exit code: 0 when all pass, 1 when one fails. */
export async function doctorBinaryCommand(
  options: { json?: boolean },
  env: NodeJS.ProcessEnv = process.env,
  run: ProbeRun = runProbe,
): Promise<number> {
  const checks = await diagnoseBinary(env, run);
  if (options.json) {
    console.log(JSON.stringify({ checks }, null, 2));
  } else {
    for (const check of checks) console.log(`${check.ok ? 'ok  ' : 'fail'} ${check.id}: ${check.message}`);
  }
  return checks.every((check) => check.ok) ? 0 : 1;
}
