/**
 * Fleet command: the registry of PRs under the PR fix loop and the escalation to a
 * human (src/features/pr-fleet). Off unless OMC_FLEET=1.
 *
 *   omc fleet record --repo <[HOST/]owner/repo> --pr <N> --round <K> --verdict <V>
 */
import { Command } from 'commander';
export declare function fleetCommand(): Command;
