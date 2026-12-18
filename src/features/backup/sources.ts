import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_PREFIX, REDACTED_VALUE, SECRET_KEYS } from './constants.js';
import type { BackupFile, BackupLocations, CollectOptions } from './types.js';

/** Temporary files written by atomic-write: `.<name>.tmp.<id>`. */
const TEMP_FILE = /^\..+\.tmp\.[0-9a-f-]+$/;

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

/** Lock files, rollback leftovers, atomic-write temporaries, the mutation-lock database, and logs unless requested. */
export function isExcluded(name: string, relPath: string, includeLogs: boolean): boolean {
  if (name.endsWith('.lock') || name.includes('.rollback.') || TEMP_FILE.test(name)) return true;
  if (name.startsWith('.state-mutation-locks.db')) return true;
  return relPath === 'logs' && !includeLogs;
}

function regularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Copies the state root: regular files only, symbolic links are not followed. */
function walkStateRoot(root: string, relDir: string, options: CollectOptions, out: BackupFile[]): void {
  const dir = relDir === '' ? root : join(root, relDir);
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
    if (isExcluded(entry.name, relPath, options.includeLogs)) continue;
    if (entry.isDirectory()) {
      walkStateRoot(root, relPath, options, out);
    } else if (entry.isFile()) {
      out.push({ path: relPath, ...readStableFile(join(root, relPath)) });
    }
  }
}

/** Replaces every secret value in a parsed configuration document, at any depth. */
export function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, SECRET_KEYS.has(key) ? REDACTED_VALUE : maskSecrets(child)]),
    );
  }
  return value;
}

function maskedConfig(raw: Buffer, file: string): Buffer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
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
  if (existsSync(locations.omcRoot)) walkStateRoot(locations.omcRoot, '', options, files);

  const plainConfigs: Array<[string, string]> = [
    [`${CONFIG_PREFIX}user-config.jsonc`, locations.userConfigFile],
    [`${CONFIG_PREFIX}project-config.jsonc`, locations.projectConfigFile],
  ];
  for (const [path, file] of plainConfigs) {
    if (regularFile(file)) files.push({ path, ...readStableFile(file) });
  }

  if (regularFile(locations.claudeConfigFile)) {
    const stable = readStableFile(locations.claudeConfigFile);
    files.push({
      path: `${CONFIG_PREFIX}omc-config.json`,
      mode: stable.mode,
      data: options.includeSecrets ? stable.data : maskedConfig(stable.data, locations.claudeConfigFile),
    });
  }
  return files;
}
