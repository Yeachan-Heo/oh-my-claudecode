/**
 * `omc integration-branch` command: a thin adapter over src/features/integration-branch.
 *
 * Registered only when OMC_INTEGRATION_BRANCH=1 (see src/cli/index.ts). Every
 * subcommand prints one JSON payload: exit 0 on success, 1 when a sync did not
 * finish (for example a merge conflict), 2 when the state is invalid.
 */

import { Command } from 'commander';
import {
  configureIntegrationBranch,
  integrationBranchStatus,
  IntegrationBranchError,
  syncIntegrationBranch,
} from '../../features/integration-branch/index.js';

const ERROR_SCHEMA_VERSION = 'omc_integration_branch_error_v0';

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function runAndPrint(action: () => { ok: boolean }): void {
  try {
    const payload = action();
    console.log(JSON.stringify(payload, null, 2));
    process.exitCode = payload.ok ? 0 : 1;
  } catch (error) {
    if (!(error instanceof IntegrationBranchError)) {
      throw error;
    }
    const payload = {
      ok: false,
      schema_version: ERROR_SCHEMA_VERSION,
      status: 'invalid_state',
      error: error.message,
    };
    console.log(JSON.stringify(payload, null, 2));
    process.exitCode = 2;
  }
}

/**
 * Returns the `integration-branch` command:
 *
 *   omc integration-branch configure --base-ref <ref> --integration-branch <name> --source-branch <ref>... [--replace]
 *   omc integration-branch status [--refresh-remotes]
 *   omc integration-branch sync [--candidate-ref <commit>] [--refresh-remotes] [--execute]
 */
export function integrationBranchCommand(): Command {
  const command = new Command('integration-branch');
  command.description('Rebuild one local integration branch from ordered source branches');

  command
    .command('configure')
    .description('Write the ordered integration-branch plan under the OMC state root')
    .requiredOption('--base-ref <ref>', 'base ref the integration branch is built on')
    .requiredOption('--integration-branch <name>', 'local integration branch to rebuild')
    .requiredOption('--source-branch <ref>', 'source ref, merged in the order given (repeatable)', collect, [] as string[])
    .option('--replace', 'replace a plan with other values and reset its sync receipt')
    .option('--repo-path <path>', 'repository path (default: current directory)')
    .action(
      (options: {
        baseRef: string;
        integrationBranch: string;
        sourceBranch: string[];
        replace?: boolean;
        repoPath?: string;
      }) =>
        runAndPrint(() =>
          configureIntegrationBranch({
            repoPath: options.repoPath ?? process.cwd(),
            baseRef: options.baseRef,
            integrationBranch: options.integrationBranch,
            sourceRefs: options.sourceBranch,
            replace: options.replace === true,
          }),
        ),
    );

  command
    .command('status')
    .description('Compare the base, sources and integration head with the last sync receipt')
    .option('--repo-path <path>', 'repository path (default: current directory)')
    .option('--refresh-remotes', 'fetch only the configured remote-tracking refs first; never pushes')
    .action((options: { repoPath?: string; refreshRemotes?: boolean }) =>
      runAndPrint(() =>
        integrationBranchStatus({
          repoPath: options.repoPath ?? process.cwd(),
          refreshRemotes: options.refreshRemotes === true,
        }),
      ),
    );

  command
    .command('sync')
    .description('Merge the exact source heads in order in a temporary worktree; --execute moves the integration branch')
    .option('--repo-path <path>', 'repository path (default: current directory)')
    .option(
      '--candidate-ref <commit>',
      'use a manually resolved candidate that contains the base, every source head and the upstream',
    )
    .option('--refresh-remotes', 'fetch only the configured remote-tracking refs first; never pushes')
    .option('--execute', 'move the local integration branch to the candidate')
    .action(
      (options: { repoPath?: string; candidateRef?: string; refreshRemotes?: boolean; execute?: boolean }) =>
        runAndPrint(() =>
          syncIntegrationBranch({
            repoPath: options.repoPath ?? process.cwd(),
            candidateRef: options.candidateRef,
            refreshRemotes: options.refreshRemotes === true,
            execute: options.execute === true,
          }),
        ),
    );

  return command;
}
