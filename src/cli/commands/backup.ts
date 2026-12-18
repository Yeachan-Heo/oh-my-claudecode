/**
 * `omc backup` - export, verify, restore and compare a copy of the OMC state and configuration.
 *
 * The archive format and its checks live in features/backup. This file resolves the locations
 * and prints the results.
 */

import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { collectBackupFiles, encodeBackup, type BackupLocations } from '../../features/backup/index.js';
import { getConfigPaths } from '../../config/loader.js';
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

/** `omc backup export --out <file>`: writes a new archive (mode 0600); an existing file is not overwritten. */
export async function backupExportCommand(options: BackupExportOptions): Promise<number> {
  try {
    const env = options.env ?? process.env;
    const files = collectBackupFiles(resolveBackupLocations(options), {
      includeLogs: options.includeLogs ?? false,
      includeSecrets: options.includeSecrets ?? false,
    });
    const encoded = encodeBackup(
      {
        createdAt: new Date().toISOString(),
        omcVersion: getRuntimePackageVersion(),
        projectId: getProjectIdentifier(options.cwd, env),
      },
      files,
    );
    writeFileSync(resolve(options.out), encoded.text, { flag: 'wx', mode: 0o600 });
    console.log(`archive_sha256 ${encoded.archiveSha256}`);
    console.log(`records ${encoded.records}`);
    console.log(`secrets ${options.includeSecrets ? 'included' : 'masked'}`);
    return 0;
  } catch (error) {
    console.error(`backup export failed: ${errorMessage(error)}`);
    return 1;
  }
}
