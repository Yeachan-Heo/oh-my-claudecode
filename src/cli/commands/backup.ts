/**
 * `omc backup` - export, verify, restore and compare a copy of the OMC state and configuration.
 *
 * The archive format and its checks live in features/backup. This file resolves the locations
 * and prints the results.
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getConfigPaths } from '../../config/loader.js';
import {
  CONFIG_PREFIX,
  checkRestoreDestination,
  collectBackupFiles,
  diffDigests,
  digestsOfArchive,
  digestsOfDirectory,
  encodeBackup,
  parseBackup,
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
 * It fails, and writes nothing, when the state root holds no state file: a missing root must not
 * produce an archive that holds only the configuration.
 */
export async function backupExportCommand(options: BackupExportOptions): Promise<number> {
  try {
    const env = options.env ?? process.env;
    const locations = resolveBackupLocations(options);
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
    const parsed = parseBackup(readFileSync(resolve(file), 'utf8'));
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
    const parsed = parseBackup(readFileSync(resolve(file), 'utf8'));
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
  return digestsOfArchive(parseBackup(readFileSync(path, 'utf8')));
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
