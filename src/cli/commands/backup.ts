/**
 * `omc backup` - export, verify, restore and compare a copy of the OMC state and configuration.
 *
 * The archive format and its checks live in features/backup. This file resolves the locations
 * and prints the results.
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getConfigPaths } from '../../config/loader.js';
import { MAX_ARCHIVE_BYTES } from '../../features/backup/constants.js';
import {
  CONFIG_PREFIX,
  checkRestoreDestination,
  collectBackupFiles,
  diffDigests,
  digestsOfArchive,
  digestsOfDirectory,
  encodeBackup,
  isSameOrInside,
  parseBackup,
  resolveThroughLinks,
  restoreBackupFiles,
  restoreState,
  type BackupLocations,
} from '../../features/backup/index.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { getOmcRoot, getProjectIdentifier } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';

/** Where a backup command reads its locations from. Both default to the process; tests pass them. */
export interface BackupScope {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface BackupExportOptions extends BackupScope {
  out: string;
  includeLogs?: boolean;
  includeSecrets?: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads an archive as text. A file over MAX_ARCHIVE_BYTES fails before it is read: the archive is held in one string, which V8 cannot make
 * past about 512 MiB, so a larger one would fail with a generic error.
 */
function readArchive(file: string): string {
  const path = resolve(file);
  const size = statSync(path).size;
  if (size > MAX_ARCHIVE_BYTES) {
    throw new Error(`archive is ${size} bytes, over the archive limit of ${MAX_ARCHIVE_BYTES} bytes`);
  }
  return readFileSync(path, 'utf8');
}

export function resolveBackupLocations(scope: BackupScope = {}): BackupLocations {
  const env = scope.env ?? process.env;
  const config = getConfigPaths(scope.cwd ?? process.cwd());
  return {
    omcRoot: getOmcRoot(scope.cwd, env),
    claudeConfigFile: join(getClaudeConfigDir(), '.omc-config.json'),
    userConfigFile: config.user,
    projectConfigFile: config.project,
  };
}

/**
 * `omc backup export --out <file>`: writes a new archive (mode 0600); an existing file is not overwritten.
 * It fails, and writes nothing, when the state root holds no state file (a missing root must not
 * produce an archive that holds only the configuration), when `--out` is inside the state root, and
 * when the state or the archive would be over its limit (MAX_STATE_BYTES, MAX_ARCHIVE_BYTES).
 */
export async function backupExportCommand(options: BackupExportOptions): Promise<number> {
  try {
    const env = options.env ?? process.env;
    const locations = resolveBackupLocations(options);
    // An archive written inside the state root would be read back as a state file by the next export, and grow with every export.
    if (isSameOrInside(resolveThroughLinks(options.out), resolveThroughLinks(locations.omcRoot))) {
      throw new Error(`${options.out} is inside the state root ${locations.omcRoot}; write the archive outside it`);
    }
    const files = collectBackupFiles(locations, {
      includeLogs: options.includeLogs ?? false,
      includeSecrets: options.includeSecrets ?? false,
    });
    const stateFiles = files.filter((file) => !file.path.startsWith(CONFIG_PREFIX)).length;
    if (stateFiles === 0) {
      throw new Error(
        `no state files under ${locations.omcRoot}; nothing to back up from this state root. ` +
          'If the state lives in a centralized directory, set OMC_STATE_DIR in the environment of this command',
      );
    }
    const encoded = encodeBackup(
      {
        createdAt: new Date().toISOString(),
        omcVersion: getRuntimePackageVersion(),
        projectId: getProjectIdentifier(options.cwd, env),
      },
      files,
    );
    writeFileSync(resolve(options.out), encoded.text, { flag: 'wx', mode: 0o600 });
    console.log(`state_root ${locations.omcRoot}`);
    console.log(`state_files ${stateFiles}`);
    console.log(`archive_sha256 ${encoded.archiveSha256}`);
    console.log(`records ${encoded.records}`);
    console.log(`secrets ${options.includeSecrets ? 'included' : 'masked'}`);
    return 0;
  } catch (error) {
    console.error(`backup export failed: ${errorMessage(error)}`);
    return 1;
  }
}

export interface BackupVerifyOptions {
  expectedSha256?: string;
}

/** `omc backup verify <file>`: checks the chain, the seal and every record hash; exit code 1 on any failure. */
export async function backupVerifyCommand(file: string, options: BackupVerifyOptions = {}): Promise<number> {
  try {
    const parsed = parseBackup(readArchive(file));
    const expected = options.expectedSha256?.toLowerCase();
    if (expected !== undefined && expected !== parsed.archiveSha256) {
      throw new Error(`archive_sha256 is ${parsed.archiveSha256}, not the expected value`);
    }
    console.log(`archive_sha256 ${parsed.archiveSha256}`);
    console.log(`files ${parsed.files.length}`);
    console.log('verified');
    return 0;
  } catch (error) {
    console.error(`backup verify failed: ${errorMessage(error)}`);
    return 1;
  }
}

export interface BackupRestoreOptions extends BackupScope {
  destination: string;
  execute?: boolean;
}

/**
 * `omc backup restore <file> --destination <dir>`: the archive is checked first. Without --execute
 * only the plan is printed; nothing is written.
 */
export async function backupRestoreCommand(file: string, options: BackupRestoreOptions): Promise<number> {
  try {
    const parsed = parseBackup(readArchive(file));
    const destination = resolve(options.destination);
    checkRestoreDestination(destination, resolveBackupLocations(options).omcRoot);
    if (options.execute !== true) {
      for (const entry of parsed.files) console.log(`would restore ${entry.path} (${entry.data.length} bytes)`);
      console.log(`dry run: nothing written to ${destination}; add --execute to restore`);
      return 0;
    }
    restoreBackupFiles(destination, parsed);
    console.log(`restored ${parsed.files.length} files to ${destination}`);
    console.log('verified');
    return 0;
  } catch (error) {
    console.error(`backup restore failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** The digests of one side of a comparison: an archive (checked first) or a restored directory. */
function digestsOf(source: string): Map<string, string> {
  const path = resolve(source);
  if (statSync(path).isDirectory()) return digestsOfDirectory(path);
  return digestsOfArchive(parseBackup(readArchive(path)));
}

/**
 * `omc backup compare <a> <b>`: each side is an archive or a restored directory. Prints the paths
 * that are added (only in b), removed (only in a) or changed (SHA-256 differs), as JSON.
 */
export async function backupCompareCommand(left: string, right: string): Promise<number> {
  try {
    console.log(JSON.stringify(diffDigests(digestsOf(left), digestsOf(right))));
    return 0;
  } catch (error) {
    console.error(`backup compare failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** `omc backup receipt <dir>`: prints verified, incomplete or absent; the exit code is 0 only for verified. */
export async function backupReceiptCommand(directory: string): Promise<number> {
  const state = restoreState(resolve(directory));
  console.log(state);
  return state === 'verified' ? 0 : 1;
}
