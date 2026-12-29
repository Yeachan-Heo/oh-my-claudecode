/**
 * `omc policy`: the reviewed posture in `.omc/policy.jsonc` checked against the Claude Code configuration.
 *
 * Exit codes: 0 clean, 1 findings (or a policy file that is not valid, or a state that differs from the accepted one),
 * 2 error (a missing policy file, an unreadable file, nothing accepted yet, or a command-line error). `watch` ends on a
 * signal with 130 (SIGINT) or 143 (SIGTERM).
 */
import { Command } from 'commander';
import { type EvidenceOptions } from '../../policy/evidence.js';
import type { OmcStateSource } from '../../policy/omc-state.js';
import { type FindingSeverity, type PolicyFinding } from '../../policy/types.js';
export interface PolicyCheckOptions {
    /** Directory the policy file and the repository files are resolved against; the current directory by default. */
    cwd?: string;
    json?: boolean;
    /** Locations of the configuration files; the defaults are the real ones (tests point them into a temporary root). */
    evidence?: EvidenceOptions;
    /** The team role to check: its scopes, its worker profile and its provider. */
    role?: string;
    /** The lowest level shown: `error` hides the warnings, and the default `warn` shows every finding. */
    severityMin?: FindingSeverity;
    /** The OMC state that the team and ingress rules read; the repository's configuration by default. */
    omc?: OmcStateSource;
}
export interface PolicyStateOptions {
    cwd?: string;
    evidence?: EvidenceOptions;
}
export interface PolicyWatchOptions extends PolicyStateOptions {
    /** One check, then exit; without it the check repeats every `intervalMs` until a signal. */
    once?: boolean;
    intervalMs?: number;
}
export interface PolicyFixOptions {
    cwd?: string;
    /** Write the repairs; without it the command only lists them. */
    apply?: boolean;
    evidence?: EvidenceOptions;
}
export interface PolicyCompareOptions {
    cwd?: string;
    /** Base policy file, relative to `cwd` or absolute. */
    base: string;
    /** Policy file to compare; `.omc/policy.jsonc` by default. */
    file?: string;
}
/** Prints findings as JSON, or as one line per finding with its fix hint. */
export declare function printFindings(findings: PolicyFinding[], json: boolean | undefined): void;
/** Runs `omc policy check` and prints the findings. Returns the exit code. */
export declare function policyCheckCommand(options: PolicyCheckOptions): number;
/**
 * Runs `omc policy accept`: stores the attestation of the current state. A state with findings is not accepted (exit 1)
 * and nothing is written.
 */
export declare function policyAcceptCommand(options: PolicyStateOptions): number;
/**
 * Runs `omc policy watch`. With `once`, one comparison and its exit code. Otherwise the comparison repeats every
 * interval and prints each change of result, until SIGINT (130) or SIGTERM (143).
 */
export declare function policyWatchCommand(options: PolicyWatchOptions): Promise<number>;
/**
 * Runs `omc policy fix`. Lists the narrowing repairs; with `apply` writes them to .claude/settings.local.json (the only
 * file it writes) and checks again. Exit codes: 0 no finding remains, 1 findings remain (after a dry run, the repairs
 * are still pending), 2 error.
 */
export declare function policyFixCommand(options: PolicyFixOptions): number;
/**
 * Runs `omc policy compare`: 0 when the file is at least as strict as the base, 1 when it is weaker or missing a
 * requirement (also when the file itself is invalid), 2 on error (a missing or invalid base, or a missing file).
 */
export declare function policyCompareCommand(options: PolicyCompareOptions): number;
/**
 * The `omc policy` command group. A usage error (an unknown option or command) exits 2: the handler remaps the exit
 * code and rethrows, and the program parse wrapper in cli/index.ts turns the rethrown CommanderError into the exit
 * code. The handler is set before the subcommands are added so that they inherit it.
 */
export declare function buildPolicyCommand(): Command;
