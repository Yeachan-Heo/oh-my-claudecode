import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseJsonc } from '../../utils/jsonc.js';
import {
  CONFIG_PREFIX,
  MAX_STATE_BYTES,
  REDACTED_VALUE,
  SECRET_KEY_CONTAINS,
  SECRET_KEY_SUFFIX,
  SECRET_KEYS,
  SECRET_TOKEN_KEY,
  SECRET_URI_KEY,
  TOKEN_BUDGET_PREFIX,
  URI_PASSWORD,
} from './constants.js';
import { isSafeArchivePath } from './format.js';
import type { BackupFile, BackupLocations, CollectOptions } from './types.js';

/** Temporary files written by atomic-write: `.<name>.tmp.<id>`. */
const TEMP_FILE = /^\..+\.tmp\.[0-9a-f-]+$/;

/** Error codes of a path that is not there, as opposed to one that cannot be read. */
const MISSING_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);

/**
 * Reads a file whose bytes are the same before and after the read. A file that changes during the
 * read is read again; after three tries the read fails rather than archive a mixed state.
 */
export function readStableFile(path: string): { data: Buffer; mode: number } {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = statSync(path);
    const data = readFileSync(path);
    const after = statSync(path);
    if (
      before.dev === after.dev &&
      before.ino === after.ino &&
      before.size === after.size &&
      before.mtimeMs === after.mtimeMs &&
      data.length === after.size
    ) {
      return { data, mode: after.mode & 0o777 };
    }
  }
  throw new Error(`${path} changed while it was being read`);
}

/** The bytes of the files one export has read so far, checked against MAX_STATE_BYTES (see readCounted). */
interface ReadBudget {
  bytes: number;
}

function overStateLimit(relPath: string): Error {
  return new Error(
    `the files to back up are over the archive limit of ${MAX_STATE_BYTES} bytes (at ${relPath}); ` +
      'back up the largest files another way, and leave out --include-logs if the logs are the large part',
  );
}

/**
 * Reads a file for a backup and counts its bytes against MAX_STATE_BYTES. The size comes from the file system before the read, so a file that
 * takes the total over the limit is refused before any of it is read; the count is then corrected to the bytes actually read.
 */
function readCounted(path: string, relPath: string, budget: ReadBudget): { data: Buffer; mode: number } {
  if (budget.bytes + statSync(path).size > MAX_STATE_BYTES) throw overStateLimit(relPath);
  const stable = readStableFile(path);
  budget.bytes += stable.data.length;
  if (budget.bytes > MAX_STATE_BYTES) throw overStateLimit(relPath);
  return stable;
}

/** Lock files, rollback leftovers, atomic-write temporaries, the mutation-lock database, and logs unless requested. */
export function isExcluded(name: string, relPath: string, includeLogs: boolean): boolean {
  if (name.endsWith('.lock') || name.includes('.rollback.') || TEMP_FILE.test(name)) return true;
  if (name.startsWith('.state-mutation-locks.db')) return true;
  return relPath === 'logs' && !includeLogs;
}

/**
 * A configuration location: false when nothing is there. Symbolic links are followed, as the application reads the file
 * through them. A link whose target is missing, or a location that is not a regular file, fails the export rather than
 * drop the file from the archive without a word.
 */
function configFileExists(path: string): boolean {
  try {
    lstatSync(path);
  } catch (error) {
    if (MISSING_CODES.has((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
  if (!statSync(path).isFile()) throw new Error(`${path} is not a regular file`);
  return true;
}

/** Copies the state root: regular files only, symbolic links are not followed. */
function walkStateRoot(root: string, relDir: string, options: CollectOptions, out: BackupFile[], budget: ReadBudget): void {
  const dir = relDir === '' ? root : join(root, relDir);
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
    if (isExcluded(entry.name, relPath, options.includeLogs)) continue;
    if (entry.isDirectory()) {
      walkStateRoot(root, relPath, options, out, budget);
    } else if (entry.isFile()) {
      // verify and restore refuse such a path, so an archive that holds it could never be restored: refuse it here, before the file is read
      if (!isSafeArchivePath(relPath)) {
        throw new Error(
          `state file ${relPath} cannot be restored from a backup (a backslash or a drive letter in its name); rename it, then export again`,
        );
      }
      out.push({ path: relPath, ...readCounted(join(root, relPath), relPath, budget) });
    }
  }
}

function isSecretKey(key: string): boolean {
  const token = SECRET_TOKEN_KEY.test(key) && !TOKEN_BUDGET_PREFIX.test(key);
  return token || SECRET_KEYS.has(key) || SECRET_KEY_SUFFIX.test(key) || SECRET_KEY_CONTAINS.test(key);
}

/** One entry of a configuration object: a secret key is replaced whole, a Uri key keeps its URL but not its password. */
function maskEntry(key: string, child: unknown): unknown {
  if (isSecretKey(key)) return REDACTED_VALUE;
  if (typeof child === 'string' && SECRET_URI_KEY.test(key)) return child.replace(URI_PASSWORD, `$1${REDACTED_VALUE}@`);
  return maskSecrets(child);
}

/** Replaces every secret value in a parsed configuration document, at any depth. */
export function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, maskEntry(key, child)]));
  }
  return value;
}

function maskedConfig(raw: Buffer, file: string): Buffer {
  let parsed: unknown;
  try {
    parsed = parseJsonc(raw.toString('utf8'));
  } catch {
    throw new Error(`${file} is not valid JSON, so its secrets cannot be masked; export it with --include-secrets`);
  }
  return Buffer.from(`${JSON.stringify(maskSecrets(parsed), null, 2)}\n`, 'utf8');
}

/**
 * The files of a backup, in a fixed order: the state root (paths relative to it), then the
 * configuration files under `omc-config/`. A location that does not exist is skipped.
 */
export function collectBackupFiles(locations: BackupLocations, options: CollectOptions): BackupFile[] {
  const files: BackupFile[] = [];
  const budget: ReadBudget = { bytes: 0 };
  if (existsSync(locations.omcRoot)) walkStateRoot(locations.omcRoot, '', options, files, budget);

  const configs: Array<[string, string]> = [
    [`${CONFIG_PREFIX}user-config.jsonc`, locations.userConfigFile],
    [`${CONFIG_PREFIX}project-config.jsonc`, locations.projectConfigFile],
    [`${CONFIG_PREFIX}omc-config.json`, locations.claudeConfigFile],
  ];
  for (const [path, file] of configs) {
    if (!configFileExists(file)) continue;
    const stable = readCounted(file, path, budget);
    files.push({
      path,
      mode: stable.mode,
      data: options.includeSecrets ? stable.data : maskedConfig(stable.data, file),
    });
  }
  return files;
}
