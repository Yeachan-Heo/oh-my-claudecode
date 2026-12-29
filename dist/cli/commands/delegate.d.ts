/**
 * `omc delegate`: permission levels for a delegate agent (a service account reached through an MCP server). `init` writes
 * `.omc/delegate.jsonc` and prints the permission rules to paste into the settings; `check` reports the conditions of
 * level 3. The guard that enforces the file runs only with OMC_DELEGATE=1.
 *
 * Exit codes: 0 ok, 1 a level 3 condition is missing (check only), 2 error.
 */
import { Command } from 'commander';
import type { EvidenceOptions } from '../../policy/evidence.js';
export interface DelegateInitCommandOptions {
    cwd?: string;
    level: number;
    read?: string[];
    draft?: string[];
    send?: string[];
    admin?: string[];
    hardBlock?: string[];
}
/** Runs `omc delegate init`: writes the file and prints the permission rules as JSON. Returns the exit code. */
export declare function delegateInitCommand(options: DelegateInitCommandOptions): number;
export interface DelegateCheckCommandOptions {
    cwd?: string;
    evidence?: EvidenceOptions;
}
/** Runs `omc delegate check`: prints the report as JSON. Returns the exit code. */
export declare function delegateCheckCommand(options: DelegateCheckCommandOptions): number;
/** The `omc delegate` command group. */
export declare function buildDelegateCommand(): Command;
