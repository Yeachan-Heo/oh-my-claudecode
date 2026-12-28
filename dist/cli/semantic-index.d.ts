/**
 * `omc index build|status|clear`: the semantic index of the project. build needs OMC_SEMANTIC_INDEX=1 (the feature is off
 * by default); status and clear work on whatever index exists. The run functions take the project root, so tests drive
 * them without the command line.
 */
import { Command } from 'commander';
export interface IndexCommandResult {
    exitCode: number;
    stdout: string[];
    stderr: string[];
}
export declare function runIndexBuild(root: string, env?: NodeJS.ProcessEnv): Promise<IndexCommandResult>;
export declare function runIndexStatus(root: string, json: boolean): IndexCommandResult;
export declare function runIndexClear(root: string): IndexCommandResult;
export declare function semanticIndexCommand(): Command;
