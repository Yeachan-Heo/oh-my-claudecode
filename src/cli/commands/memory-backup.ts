/**
 * `omc memory backup run|list|status` and `omc memory restore <snapshot>` - snapshots of the memory set (features/memory-bundle/backup).
 */
import { resolve } from 'node:path';
import type { Command } from 'commander';
import {
  backupSwitchOn,
  listMemoryBackups,
  memoryBackupStatus,
  restoreMemoryBackup,
  runMemoryBackup,
  runMemoryBackupIfDue,
} from '../../features/memory-bundle/backup.js';
import {
  libraryBackedUp,
  listLibraryBackups,
  restoreLibraryBackup,
  runLibraryBackup,
  runLibraryBackupIfDue,
} from '../../features/memory-bundle/library-backup.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface MemoryBackupScope {
  project?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** Write only when the newest snapshot is at least one interval old (the session-start launch). */
  ifDue?: boolean;
  /** Restore a snapshot taken in another project (its project identifier differs from this project's). */
  otherProject?: boolean;
  /** Restore the events database and skills of the snapshot too, also when it was taken in another checkout. */
  wholeSet?: boolean;
  /** Restore the global library from a library snapshot instead of the project's memory set. */
  library?: boolean;
}

function projectOf(scope: MemoryBackupScope): string {
  return resolve(scope.project ?? process.cwd());
}

/** `omc memory backup run [--if-due]`: writes a snapshot now (or when due) of the project and, when the registry takes it, of the library; applies the retention. */
export async function memoryBackupRunCommand(scope: MemoryBackupScope = {}): Promise<number> {
  try {
    const options = { projectRoot: projectOf(scope), env: scope.env, now: scope.now };
    const result = scope.ifDue ? runMemoryBackupIfDue(options) : runMemoryBackup(options);
    if (result === null) console.log('backup skipped: the newest snapshot is within the interval');
    else console.log(`backup ${result.name}: ${result.files} files, ${result.records} records`);
    if (libraryBackedUp()) {
      const library = scope.ifDue
        ? runLibraryBackupIfDue({ env: scope.env, now: scope.now })
        : runLibraryBackup({ env: scope.env, now: scope.now });
      if (library === null) console.log('library backup skipped: the newest library snapshot is within the interval');
      else console.log(`library backup ${library.name}: ${library.files} files, ${library.records} records`);
    }
    return 0;
  } catch (error) {
    console.error(`memory backup failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** `omc memory backup list`: one line per snapshot with its checkout, `BAD` when its verification fails, `other project` for another project identifier. */
export async function memoryBackupListCommand(scope: MemoryBackupScope = {}): Promise<number> {
  try {
    for (const snapshot of listMemoryBackups(projectOf(scope))) {
      console.log(`${snapshot.name} ${snapshot.bad ? 'BAD' : 'ok'}${snapshot.reason ? ` (${snapshot.reason})` : ''}, checkout ${snapshot.checkout}${snapshot.otherProject ? ', other project' : ''}`);
    }
    for (const snapshot of listLibraryBackups()) {
      console.log(`library ${snapshot.name} ${snapshot.bad ? 'BAD' : 'ok'}${snapshot.reason ? ` (${snapshot.reason})` : ''}`);
    }
    return 0;
  } catch (error) {
    console.error(`memory backup list failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** `omc memory backup status`: exit 1 when there is no snapshot or the newest is older than two intervals. */
export async function memoryBackupStatusCommand(scope: MemoryBackupScope = {}): Promise<number> {
  try {
    const status = memoryBackupStatus(projectOf(scope), scope.env ?? process.env, scope.now ?? new Date());
    console.log(`automatic snapshots: ${backupSwitchOn(scope.env ?? process.env) ? 'on' : 'off'}`);
    console.log(`newest: ${status.newest ?? 'none'}${status.newestBad ? ' BAD' : ''}`);
    if (status.ageHours !== null) console.log(`age: ${status.ageHours.toFixed(1)} h, interval ${status.intervalHours} h`);
    console.log(status.stale ? 'status: stale' : 'status: ok');
    return status.stale ? 1 : 0;
  } catch (error) {
    console.error(`memory backup status failed: ${errorMessage(error)}`);
    return 1;
  }
}

/**
 * `omc memory restore <snapshot>`: a pre-restore snapshot first, then the snapshot's memory set replaces the current one, or only the shared memory when
 * the snapshot is of another checkout (see restoreMemoryBackup). Under OMC_MEMORY=1 a snapshot of the main worktree restored there without --whole-set
 * also takes the project's events database back to the snapshot, so observations added after it are removed; the pre-restore snapshot keeps them.
 */
export async function memoryRestoreCommand(name: string, scope: MemoryBackupScope = {}): Promise<number> {
  try {
    if (scope.library === true) {
      const library = restoreLibraryBackup({ name, env: scope.env, now: scope.now });
      console.log(`restored ${library.restored} library files from ${name}, removed ${library.removed}`);
      console.log(`pre-restore snapshot: ${library.preRestore}`);
      return 0;
    }
    const result = await restoreMemoryBackup({
      projectRoot: projectOf(scope),
      name,
      env: scope.env,
      now: scope.now,
      otherProject: scope.otherProject === true,
      wholeSet: scope.wholeSet === true,
    });
    console.log(`restored ${result.restored} files from ${name}, removed ${result.removed}`);
    if (result.scope === 'shared') {
      const otherCheckout = result.skipped - result.projectEventsSkipped;
      const left: string[] = [];
      if (result.projectEventsSkipped > 0) left.push('the events database of the project, shared by its worktrees, was left as it is');
      if (otherCheckout > 0) left.push(`${otherCheckout} ${otherCheckout === 1 ? 'file' : 'files'} of another checkout (events database, skills) ${otherCheckout === 1 ? 'was' : 'were'} left as they are`);
      console.log(`only the shared memory (project memory, notepad, wiki) was restored; ${left.join('; ')}; --whole-set restores them too`);
    }
    console.log(`pre-restore snapshot: ${result.preRestore}`);
    return 0;
  } catch (error) {
    console.error(`memory restore failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** Registers `omc memory backup run|list|status` and `omc memory restore <snapshot>`. */
export function registerMemoryBackupCommands(memoryCmd: Command): void {
  const backup = memoryCmd.command('backup').description('Snapshots of the memory set (OMC_MEMORY_BACKUP=1 takes one at session start)');
  const withProject = (command: Command) => command.option('--project <dir>', 'Project directory (default: the current one)');
  withProject(backup.command('run').description('Write a snapshot now'))
    .option('--if-due', 'Write only when the newest snapshot is at least one interval old')
    .action(async (options: { project?: string; ifDue?: boolean }) => {
      process.exitCode = await memoryBackupRunCommand({ project: options.project, ifDue: options.ifDue });
    });
  withProject(backup.command('list').description('List the snapshots, newest first; BAD marks a failed verification'))
    .action(async (options: { project?: string }) => {
      process.exitCode = await memoryBackupListCommand({ project: options.project });
    });
  withProject(backup.command('status').description('Exit 1 when the newest snapshot is older than two intervals'))
    .action(async (options: { project?: string }) => {
      process.exitCode = await memoryBackupStatusCommand({ project: options.project });
    });
  withProject(memoryCmd.command('restore <snapshot>').description('Restore the memory set from a snapshot (a pre-restore snapshot is taken first). Under OMC_MEMORY=1 in the main worktree, restoring its own snapshot also takes the project events database back to it, removing observations added after it; the pre-restore snapshot keeps them'))
    .option('--other-project', 'Restore a snapshot taken in another project (refused otherwise)')
    .option('--whole-set', 'Restore the events database and skills of the snapshot too, also from another checkout or a removed worktree; the events database goes back to the snapshot, so observations added after it are removed')
    .option('--library', 'Restore the global library from a library snapshot')
    .action(async (snapshot: string, options: { project?: string; otherProject?: boolean; wholeSet?: boolean; library?: boolean }) => {
      process.exitCode = await memoryRestoreCommand(snapshot, { project: options.project, otherProject: options.otherProject, wholeSet: options.wholeSet, library: options.library });
    });
}
