/**
 * `omc locks`: the file edit claims of parallel agents (OMC_FILE_LOCKS=1).
 *   omc locks list                      every claim, its owner, and whether the owner is live
 *   omc locks release <path> [--force]  remove the claim of a file; a live owner is kept unless --force
 */

import { join, resolve } from 'path';
import { Command } from 'commander';
import { getOmcRoot, resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { listFileClaims, releaseFileClaim } from '../../../scripts/lib/file-edit-claims.mjs';

export interface LocksOptions {
  /** Project directory; the current directory by default. */
  directory?: string;
}

interface FileClaim {
  path: string;
  owner: { agent_id: string; session_id: string | null };
  claimed_at: number;
  live: boolean;
}

/** The claims live under the state root the hook uses (the git toplevel, as resolveOmcStateRoot), not under the directory the command runs in. */
function claimStateDirOf(directory: string): string {
  return join(getOmcRoot(resolveToWorktreeRoot(directory)), 'state');
}

/** The tracker writes the agent state under the state root of the directory it runs in; the liveness of a claim owner reads it there. */
function trackerStateDirOf(directory: string): string {
  return join(getOmcRoot(directory), 'state');
}

/** Runs `omc locks list`: one line per claim. Returns the exit code. */
export function listLocks(options: LocksOptions = {}): number {
  const directory = resolve(options.directory ?? process.cwd());
  const claims = listFileClaims({ stateDir: claimStateDirOf(directory), trackerStateDir: trackerStateDirOf(directory) }) as FileClaim[];
  if (claims.length === 0) {
    console.log('no file claims');
    return 0;
  }
  for (const claim of claims) {
    const owner = claim.owner.agent_id === 'main' ? 'main thread' : `agent ${claim.owner.agent_id}`;
    console.log(`${claim.live ? 'live ' : 'stale'} ${claim.path}  ${owner}  since ${new Date(claim.claimed_at).toISOString()}`);
  }
  return 0;
}

export interface ReleaseLockOptions extends LocksOptions {
  /** Remove the claim even while its owner is live. */
  force?: boolean;
}

/** Runs `omc locks release <path>`. Returns the exit code: 1 when a live owner keeps the claim. */
export function releaseLock(filePath: string, options: ReleaseLockOptions = {}): number {
  const directory = resolve(options.directory ?? process.cwd());
  const target = resolve(directory, filePath);
  const result = releaseFileClaim({ stateDir: claimStateDirOf(directory), trackerStateDir: trackerStateDirOf(directory), filePath: target, force: options.force === true }) as {
    status: 'released' | 'absent' | 'refused' | 'unavailable';
    record: FileClaim | null;
  };
  switch (result.status) {
    case 'released':
      console.log(`released ${result.record?.path ?? target}`);
      return 0;
    case 'absent':
      console.log(`no claim on ${target}`);
      return 0;
    case 'refused':
      console.error(`refused: ${result.record?.owner.agent_id ?? 'the owner'} still runs; the claim stays. Use --force to remove it.`);
      return 1;
    default:
      console.error(`claim record of ${target} is locked by another writer; try again`);
      return 1;
  }
}

/** The `omc locks` command group. */
export function locksCommand(): Command {
  const locks = new Command('locks').description('List and release the file edit claims of parallel agents (OMC_FILE_LOCKS=1)');
  locks
    .command('list')
    .description('List the file edit claims with their owners and whether each owner is live')
    .action(() => {
      process.exit(listLocks());
    });
  locks
    .command('release')
    .description('Remove the claim of a file; a live owner keeps it unless --force is given')
    .argument('<path>', 'file whose claim is removed')
    .option('--force', 'remove the claim even while its owner is live')
    .addHelpText('after', `
Examples:
  $ omc locks list
  $ omc locks release src/app.ts
  $ omc locks release src/app.ts --force
`)
    .action((filePath: string, opts: { force?: boolean }) => {
      process.exit(releaseLock(filePath, { force: opts.force === true }));
    });
  return locks;
}
