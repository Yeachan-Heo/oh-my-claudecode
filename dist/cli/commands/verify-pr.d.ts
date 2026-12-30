/**
 * `omc verify-pr <op>`: deep verification of a PR in a container, the host side of the verify-pr skill.
 * Every subcommand refuses unless OMC_ENABLE_VERIFY_PR=1 is set. Exit codes follow the operation; the checker
 * returns 1 for a refused round, the gate returns 3 when another process owns it.
 */
import type { Command } from 'commander';
export declare const VERIFY_PR_ENABLE_VARIABLE = "OMC_ENABLE_VERIFY_PR";
export declare function verifyPrCommand(program: Command): Command;
