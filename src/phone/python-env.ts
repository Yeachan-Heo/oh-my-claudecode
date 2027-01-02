/**
 * The installed phone code: a copy of scripts/phone with its own venv under versions/<version>, the launcher that starts
 * bridge.py of that version, and runtime.json. A new version gets a new directory, so a call that runs on the old one
 * keeps its files; the next start uses the new one.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { maskHighConfidenceSecrets } from '../../scripts/lib/jev-mask.mjs';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../lib/atomic-write.js';
import { terminalText } from '../lib/terminal-text.js';
import { getRuntimePackageVersion } from '../lib/version.js';
import { getPackageDir } from '../utils/package-dir.js';
import type { PhoneConfig } from './config.js';
import { phonePaths } from './paths.js';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program and returns its exit code and output. A program that cannot start has a code other than 0. */
export type RunCommand = (
  command: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

export type PythonFound = { ok: true; command: string; version: string } | { ok: false; hint: string };

/** The venv is built from a Python of this range: the pins in requirements.lock need it. */
const MINOR_MIN = 12;
const MINOR_MAX = 14;
const CANDIDATES = ['python3.14', 'python3.13', 'python3.12', 'python3'];
const VERSION_QUERY = "import sys; print('%d.%d' % sys.version_info[:2])";
/** Written after a successful install; holds the sha256 of requirements.lock it was made from. */
const INSTALLED_MARK = '.installed';
/** The end of a failed program's error output that an error message shows. */
const ERROR_TAIL_LINES = 3;
const ERROR_TAIL_CHARS = 300;

/** Runs a program with execFile and resolves with its exit code and output; a program that cannot start gets code 1. */
export function runProgram(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd: options.cwd, env: options.env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * When the install of a version folder finished (its mark and the venv's Python exist), as the mark's time in ms;
 * null for a folder that is missing or unfinished.
 */
export function installedAt(dir: string): number | null {
  if (!existsSync(venvPython(dir))) return null;
  const mark = join(dir, INSTALLED_MARK);
  return existsSync(mark) ? statSync(mark).mtimeMs : null;
}

/** The first Python of the range that runs here, or the versions that were found outside it. */
export async function findPython(run: RunCommand): Promise<PythonFound> {
  const outside: string[] = [];
  for (const command of CANDIDATES) {
    const result = await run(command, ['-c', VERSION_QUERY]);
    const match = /^3\.(\d+)$/.exec(result.stdout.trim());
    if (result.code !== 0 || match === null) continue;
    const minor = Number(match[1]);
    if (minor >= MINOR_MIN && minor <= MINOR_MAX) return { ok: true, command, version: `3.${minor}` };
    outside.push(`3.${minor}`);
  }
  if (outside.length > 0) {
    return { ok: false, hint: `Python 3.12 to 3.14 is needed; found ${outside.join(', ')}. Install one and run setup again.` };
  }
  return { ok: false, hint: 'Python 3.12 to 3.14 was not found (tried python3.14, python3.13, python3.12, python3).' };
}

/**
 * Makes versions/<version>: a copy of scripts/phone and a venv with the pins of requirements.lock. A directory from an
 * earlier install that finished is reused as it is; one without its mark is removed and built again. Returns the path
 * of the venv's Python.
 */
export async function ensurePythonEnv(version: string, run: RunCommand): Promise<string> {
  const dir = versionDirOf(version);
  const lock = readFileSync(lockFile());
  const digest = createHash('sha256').update(lock).digest('hex');
  const python = venvPython(dir);
  if (readMark(dir) === digest && existsSync(python)) return python;

  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  cpSync(join(getPackageDir(), 'scripts', 'phone'), dir, {
    recursive: true,
    filter: (source) => !/__pycache__|\.pyc$/.test(source),
  });

  const found = await findPython(run);
  if (!found.ok) throw new Error(found.hint);
  const made = await run(found.command, ['-m', 'venv', join(dir, 'venv')]);
  if (made.code !== 0) throw new Error(failureText('creating the venv failed', made));
  const installed = await run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--requirement', 'requirements.lock'], {
    cwd: dir,
  });
  if (installed.code !== 0) throw new Error(failureText('installing the pinned packages failed', installed));
  atomicWriteFileSync(join(dir, INSTALLED_MARK), `${digest}\n`);
  return python;
}

/**
 * Writes the launcher bin/omc-phone-bridge (mode 0700): a shell file that exports the bridge inbox and the runtime file,
 * then starts the venv's Python with bridge.py of the current version. The version is the one of this package.
 */
export function writeBridgeLauncher(): void {
  const version = getRuntimePackageVersion();
  const paths = phonePaths(version);
  const dir = versionDirOf(version);
  const body = [
    '#!/bin/sh',
    `export OMC_PHONE_BRIDGE_DIR=${shellQuote(paths.bridgeDir)}`,
    `export OMC_PHONE_RUNTIME=${shellQuote(paths.runtimeFile)}`,
    `exec ${shellQuote(venvPython(dir))} ${shellQuote(join(dir, 'bridge.py'))} "$@"`,
    '',
  ].join('\n');
  mkdirSync(dirname(paths.bridgeLauncher), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(paths.bridgeLauncher, body);
  chmodSync(paths.bridgeLauncher, 0o700);
}

/**
 * Writes runtime.json, the settings the voice process reads (mode 0600). It holds no keys. An empty keyword list is left
 * out, so the voice process uses the words of its language pack.
 */
export function writeRuntimeFile(config: PhoneConfig): void {
  const { keywords, ...rest } = config;
  const body = keywords.length > 0 ? { ...rest, keywords } : rest;
  const file = phonePaths().runtimeFile;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(file, body);
}

function versionDirOf(version: string): string {
  const dir = phonePaths(version).versionDir;
  if (dir === undefined) throw new Error('phone version is missing');
  return dir;
}

function venvPython(dir: string): string {
  return join(dir, 'venv', 'bin', 'python');
}

function lockFile(): string {
  return join(getPackageDir(), 'scripts', 'phone', 'requirements.lock');
}

function readMark(dir: string): string | null {
  const file = join(dir, INSTALLED_MARK);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}

/** Quotes a value for a POSIX shell: single quotes, with each apostrophe written as '\''. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A failed step's message: its exit code and the end of its error output, with URL passwords masked. */
function failureText(what: string, result: CommandResult): string {
  const tail = errorTail(result.stderr);
  return `${what} (exit ${result.code})${tail === '' ? '' : `: ${tail}`}`;
}

/** The last lines of a program's error output, safe to print: URL passwords masked, control characters shown as escapes. */
function errorTail(stderr: string): string {
  const lines = maskHighConfidenceSecrets(stderr)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return terminalText(lines.slice(-ERROR_TAIL_LINES).join(' | ')).slice(-ERROR_TAIL_CHARS);
}
