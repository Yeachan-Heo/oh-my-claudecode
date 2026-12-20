import { Command } from 'commander';
/**
 * Prints an ACP failure as one line on stderr and sets exit code 1. Returns false for any other error, which the caller keeps.
 * Every async `omc acp` action rejects with AcpError on a failure; the CLI entry hands those rejections here.
 */
export declare function reportAcpError(error: unknown): boolean;
export declare function acpCommand(): Command;
