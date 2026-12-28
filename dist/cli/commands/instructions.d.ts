/**
 * `omc instructions`: rules from this machine's project memory, proposed for AGENTS.md or CLAUDE.md
 * as a reviewed pull request. Off unless OMC_INSTRUCTIONS=1.
 *
 * Exit codes: 0 done (nothing to change included), 2 wrong request or configuration, 3 the instruction
 * file cannot be edited safely, 1 anything else.
 *
 * The flow, the exit codes and the closed-PR decline follow ClickHouse/loom integrations/instructions-ci/README.md
 * (Apache-2.0). No code was copied from it.
 */
import { Command } from 'commander';
export interface InstructionsOptions {
    /** Directory inside the repository to work in. */
    cwd: string;
    /** AGENTS.md or CLAUDE.md. Default: AGENTS.md, or CLAUDE.md when only that one exists. */
    target?: string;
}
interface LoggerLike {
    log: (message?: unknown) => void;
    error: (message?: unknown) => void;
}
/**
 * Print the change the rules would make to the instruction file. Writes no instruction file; it refreshes the
 * repository's decisions file in the omc state from the branch and the closed PRs when a decline changed.
 */
export declare function instructionsPlanCommand(options: InstructionsOptions, logger?: LoggerLike): Promise<number>;
/**
 * Push the rules to the instruction branch and open or refresh its PR (see proposeInstructions).
 */
export declare function instructionsProposeCommand(options: InstructionsOptions, logger?: LoggerLike): Promise<number>;
/**
 * Write the closed-PR workflow into .github/workflows. Refuses to replace a file with other content.
 */
export declare function instructionsInstallWorkflowCommand(options: {
    cwd: string;
}, logger?: LoggerLike): number;
export declare function instructionsCommand(): Command;
export {};
