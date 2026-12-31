/**
 * Memory of check runs that passed. A key names one run: the tree id, the exact command, the copy of the repository and the
 * ignored files that can change the result. The pass is stored under the global OMC state root and is valid for 24 hours.
 * A key that cannot be named exactly is null, and then nothing is read or written under it. Reads and writes never throw.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { sha256 } from '../../lib/stable-hash.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { gitText, nulRecords } from './tree-id.js';

/** Version of the key and of the record. A change to what a key covers changes this number. */
export const PASS_FORMAT_VERSION = 1;
const PASS_TTL_MS = 24 * 60 * 60 * 1000;
const VERSION_TIMEOUT_MS = 5_000;
const IGNORED_TIMEOUT_MS = 10_000;
const KEY_PATTERN = /^[0-9a-f]{64}$/;
const NPM_COMMANDS = new Set(['npm', 'npx']);
/** Ignored names that a check leaves behind as caches; they do not change its result, so they do not tie a key to one copy. */
const CACHE_NAMES = new Set(['.omc', '.eslintcache', '.cache', '.turbo', '.nx', '.vitest', 'coverage', '.DS_Store']);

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

/**
 * The memory key of one check run, or null when the run cannot be keyed: no tree id, a build command, or a program that
 * does not answer `--version`.
 */
export function passKey({ root, treeId, argv, cwd, earlier = [] }: PassKeyInput): string | null {
  if (treeId === null || argv.length === 0 || isBuildCommand(argv)) return null;
  try {
    const repo = resolve(root);
    const dir = resolve(cwd);
    const relCwd = relative(repo, dir).split(sep).join('/');
    const program = argv[0];
    const npm = NPM_COMMANDS.has(program);
    const parts: unknown[] = [
      PASS_FORMAT_VERSION,
      process.platform,
      process.arch,
      process.version,
      process.env.NODE_ENV ?? null,
      process.env.CI ?? null,
      argv,
      relCwd,
      earlier,
      treeId,
      ...[...new Set([repo, dir])].flatMap((base) => [
        fileDigest(join(base, 'node_modules', '.package-lock.json')),
        fileDigest(join(base, 'node_modules', '.modules.yaml')),
      ]),
      envStamps(dir),
    ];
    // A copy of the repository that has ignored files beyond the known caches differs from its siblings, so its key names it.
    if (!npm || hasOtherIgnored(repo, relCwd)) parts.push(repo);
    if (!npm) parts.push(programVersion(program, dir));
    return sha256(JSON.stringify(parts));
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

/** Size and modification time of each `.env*` file in `dir`. The contents are not read. */
function envStamps(dir: string): [string, number, number][] {
  return readdirSync(dir)
    .filter((name) => name.startsWith('.env'))
    .sort()
    .flatMap((name): [string, number, number][] => {
      const stat = statSync(join(dir, name));
      return stat.isFile() ? [[name, stat.size, stat.mtimeMs]] : [];
    });
}

/** True when git lists an ignored entry that is neither a cache nor a dependency folder of the repository or of `relCwd`. */
function hasOtherIgnored(repo: string, relCwd: string): boolean {
  const listed = nulRecords(
    gitText(repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
      timeoutMs: IGNORED_TIMEOUT_MS,
    }),
  );
  return listed.some((entry) => !isKnownIgnored(entry, relCwd));
}

function isKnownIgnored(entry: string, relCwd: string): boolean {
  const isDir = entry.endsWith('/');
  const path = isDir ? entry.slice(0, -1) : entry;
  const slash = path.lastIndexOf('/');
  const name = path.slice(slash + 1);
  const parent = slash < 0 ? '' : path.slice(0, slash);
  if (name === 'node_modules') return isDir && (parent === '' || parent === relCwd);
  if (name.startsWith('.env')) return !isDir && parent === relCwd;
  return CACHE_NAMES.has(name) || name.endsWith('.tsbuildinfo');
}

function programVersion(program: string, dir: string): string {
  return execFileSync(program, ['--version'], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: VERSION_TIMEOUT_MS,
    windowsHide: true,
  }).trim();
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
