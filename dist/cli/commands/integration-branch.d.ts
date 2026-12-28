/**
 * `omc integration-branch` command: a thin adapter over src/features/integration-branch.
 *
 * Registered only when OMC_INTEGRATION_BRANCH=1 (see src/cli/index.ts). Every
 * subcommand prints one JSON payload: exit 0 on success, 1 when a sync did not
 * finish (for example a merge conflict), 2 when the state is invalid.
 */
import { Command } from 'commander';
/**
 * Returns the `integration-branch` command:
 *
 *   omc integration-branch configure --base-ref <ref> --integration-branch <name> --source-branch <ref>... [--replace]
 *   omc integration-branch status [--refresh-remotes]
 *   omc integration-branch sync [--candidate-ref <commit>] [--refresh-remotes] [--execute]
 */
export declare function integrationBranchCommand(): Command;
