/**
 * Memory of check runs that passed. A key names one run: the tree id, the exact command, the copy of the repository, the
 * environment, the ignored `.env*` files and the dependency lock files that can change the result. The pass is stored under
 * the global OMC state root and is valid for 24 hours. A key that cannot be named exactly is null, and then nothing is read
 * or written under it. Reads and writes never throw.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { spawnSpecFor } from '../../../scripts/lib/auto-check-config.mjs';
import { sha256 } from '../../lib/stable-hash.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { gitText, nulRecords } from './tree-id.js';

/** Version of the key and of the record. A change to what a key covers changes this number. */
export const PASS_FORMAT_VERSION = 2;
const PASS_TTL_MS = 24 * 60 * 60 * 1000;
const VERSION_TIMEOUT_MS = 5_000;
const IGNORED_TIMEOUT_MS = 10_000;
const KEY_PATTERN = /^[0-9a-f]{64}$/;
const NPM_COMMANDS = new Set(['npm', 'npx']);
/** Ignored names that a check leaves behind as caches; they do not change its result, so they do not tie a key to one copy. */
const CACHE_NAMES = new Set(['.omc', '.eslintcache', '.cache', '.turbo', '.nx', '.vitest', 'coverage', '.DS_Store']);
/**
 * Variables that change between shells, terminals and windows without changing a check. They are left out of the
 * environment digest, so that a pass made in one terminal is found from another.
 */
const VOLATILE_ENV =
  /^(PWD|OLDPWD|SHLVL|_|STY|WINDOWID|WINDOWPATH|SESSIONNAME|COLUMNS|LINES|COLORTERM|SSH_CLIENT|SSH_CONNECTION|SSH_TTY|XDG_VTNR)$|(^|_)(SESSION|WINDOW|TERM|TERMINAL|TMUX|GHOSTTY|WT)(_|$)/;

export interface PassRecord {
  version: number;
  passedAt: number;
  durationMs: number;
}

export interface PassKeyInput {
  root: string;
  treeId: string | null;
  /** The command exactly as it is run, for example `['npm', 'run', 'test']`. */
  argv: readonly string[];
  cwd: string;
  /** Command texts that ran earlier in the same run and may have changed ignored files, for example `npm run build`. */
  earlier?: readonly string[];
}

interface RunInputs {
  /** Digests of the dependency lock files of the repository and of the command directory. */
  locks: (string | null)[];
  /** The `.env*` files as path, size and modification time. Contents are not read. */
  env: [string, number, number][];
}

/**
 * The memory key of one check run, or null when the run cannot be keyed: no tree id, a build command, or a program that
 * does not answer its version command.
 */
export function passKey({ root, treeId, argv, cwd, earlier = [] }: PassKeyInput): string | null {
  if (treeId === null || argv.length === 0 || isBuildCommand(argv)) return null;
  try {
    const repo = resolve(root);
    const dir = resolve(cwd);
    const relCwd = posixRelative(repo, dir);
    const program = argv[0];
    const npm = NPM_COMMANDS.has(program);
    const ignored = listIgnored(repo);
    const inputs = runInputs(repo, dir);
    const parts: unknown[] = [
      PASS_FORMAT_VERSION,
      process.platform,
      process.arch,
      process.version,
      environmentDigest(),
      argv,
      relCwd,
      earlier,
      treeId,
      inputs.locks,
      inputs.env,
    ];
    // A copy of the repository that has ignored files beyond the known caches differs from its siblings, so its key names it.
    if (!npm || ignored.some((entry) => !isKnownIgnored(entry, relCwd))) parts.push(repo);
    if (!npm) parts.push(programVersion(program, dir));
    return sha256(JSON.stringify(parts));
  } catch {
    return null;
  }
}

/**
 * A digest of the inputs that a check run can change under its feet: the `.env*` files and the dependency lock files of
 * the repository and of `cwd`. Equal digests before and after a run mean that the run left them unchanged. Null when they
 * cannot be read; a null before or after the run must count as a change.
 */
export function runInputState(root: string, cwd: string): string | null {
  try {
    const repo = resolve(root);
    return sha256(JSON.stringify(runInputs(repo, resolve(cwd))));
  } catch {
    return null;
  }
}

/**
 * Stores a pass of the run keyed by `key`. A failed write only means the next run checks again. Does nothing when
 * OMC_CHECK_REUSE is 0 or the key is null.
 */
export function writePass(key: string | null, durationMs: number): void {
  if (!usableKey(key) || !reuseEnabled() || !Number.isFinite(durationMs)) return;
  let temp: string | undefined;
  try {
    const dir = passDirectory();
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const record: PassRecord = { version: PASS_FORMAT_VERSION, passedAt: now, durationMs };
    const file = passFile(key);
    temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(temp, JSON.stringify(record));
    renameSync(temp, file);
    pruneStale(dir, now);
  } catch {
    if (temp !== undefined) removeQuietly(temp);
  }
}

/** The stored pass of `key` when it is intact and younger than 24 hours. Does nothing and returns null when OMC_CHECK_REUSE is 0. */
export function readPass(key: string | null): PassRecord | null {
  if (!usableKey(key) || !reuseEnabled()) return null;
  try {
    return readFreshRecord(passFile(key), Date.now());
  } catch {
    return null;
  }
}

/** Removes the stored pass of `key`, if there is one. Does nothing for a null or malformed key. Never throws. */
export function forgetPass(key: string | null): void {
  if (!usableKey(key)) return;
  removeQuietly(passFile(key));
}

/** A `build` command, or `npm run build`: its outputs are never reused. */
function isBuildCommand(argv: readonly string[]): boolean {
  const name = argv[1] === 'run' || argv[1] === 'run-script' ? argv[2] : argv[1];
  return name === 'build';
}

function fileDigest(file: string): string | null {
  try {
    return sha256(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The inputs that a run reads besides the tree. */
function runInputs(repo: string, dir: string): RunInputs {
  const locks = [...new Set([repo, dir])].flatMap((base) => [
    fileDigest(join(base, 'node_modules', '.package-lock.json')),
    fileDigest(join(base, 'node_modules', '.modules.yaml')),
  ]);
  const envPaths = new Set<string>(listEnvFiles(repo));
  for (const base of [repo, dir]) {
    for (const name of readdirSync(base)) {
      if (isEnvName(name)) envPaths.add(posixRelative(repo, join(base, name)));
    }
  }
  const env: [string, number, number][] = [];
  for (const path of [...envPaths].sort()) {
    const stat = statSync(join(repo, path));
    if (stat.isFile()) env.push([path, stat.size, stat.mtimeMs]);
  }
  return { locks, env };
}

function isEnvName(name: string): boolean {
  return name.startsWith('.env');
}

/** The ignored `.env*` files of the repository at any depth. Folders that hold only ignored files are walked, not listed. */
function listEnvFiles(repo: string): string[] {
  return nulRecords(
    gitText(repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ':(glob)**/.env*'], {
      timeoutMs: IGNORED_TIMEOUT_MS,
    }),
  );
}

/** A digest of the environment without the volatile variables. The values are hashed, not kept. */
function environmentDigest(): string {
  const entries = Object.entries(process.env)
    .filter(([name]) => !VOLATILE_ENV.test(name))
    .map(([name, value]) => `${name}=${value ?? ''}`)
    .sort();
  return sha256(JSON.stringify(entries));
}

/** The ignored entries of the repository as git lists them: files, and folders that hold only ignored files. */
function listIgnored(repo: string): string[] {
  return nulRecords(
    gitText(repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
      timeoutMs: IGNORED_TIMEOUT_MS,
    }),
  );
}

function isKnownIgnored(entry: string, relCwd: string): boolean {
  const isDir = entry.endsWith('/');
  const path = isDir ? entry.slice(0, -1) : entry;
  const slash = path.lastIndexOf('/');
  const name = path.slice(slash + 1);
  const parent = slash < 0 ? '' : path.slice(0, slash);
  if (name === 'node_modules') return isDir && (parent === '' || parent === relCwd);
  // The `.env*` files are part of the run inputs, so they tie the key to no copy.
  if (isEnvName(name)) return !isDir;
  return CACHE_NAMES.has(name) || name.endsWith('.tsbuildinfo');
}

function posixRelative(from: string, to: string): string {
  return relative(from, to).split(sep).join('/');
}

/** The output of the program's version command, read the way the program is started. Throws when it does not answer. */
function programVersion(program: string, dir: string): string {
  const spec = spawnSpecFor([program, program === 'go' ? 'version' : '--version']);
  if ('missing' in spec || 'refused' in spec) throw new Error(`${program} cannot be started`);
  const result = spawnSync(spec.command, spec.args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: VERSION_TIMEOUT_MS,
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} version exited with ${result.status}`);
  return result.stdout.trim();
}

/** The directory of the stored passes and of their locks, under the global OMC state root. */
export function passDirectory(): string {
  return getGlobalOmcStatePath('check-passes');
}

function passFile(key: string): string {
  return join(passDirectory(), `${key}.json`);
}

function usableKey(key: string | null): key is string {
  return key !== null && KEY_PATTERN.test(key);
}

function reuseEnabled(): boolean {
  return process.env.OMC_CHECK_REUSE !== '0';
}

/** The record in `file` when it is intact, of this format and at most 24 hours old. Throws when the file cannot be read. */
function readFreshRecord(file: string, now: number): PassRecord | null {
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof value !== 'object' || value === null) return null;
  const { version, passedAt, durationMs } = value as Record<string, unknown>;
  if (!isFiniteNumber(version) || version !== PASS_FORMAT_VERSION) return null;
  if (!isFiniteNumber(passedAt) || !isFiniteNumber(durationMs)) return null;
  const age = now - passedAt;
  return age >= 0 && age < PASS_TTL_MS ? { version, passedAt, durationMs } : null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Removes every pass record that reads would not use: expired, damaged or of another format. */
function pruneStale(dir: string, now: number): void {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    let fresh: PassRecord | null = null;
    try {
      fresh = readFreshRecord(file, now);
    } catch {
      fresh = null;
    }
    if (fresh === null) removeQuietly(file);
  }
}

function removeQuietly(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // The file stays until a later write removes it.
  }
}
