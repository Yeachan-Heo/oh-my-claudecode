import { Command } from 'commander';
export interface CouncilStartOptions {
    cwd: string;
    env: NodeJS.ProcessEnv;
    task: string;
    contextFiles: string[];
    argv: string[];
}
export interface CouncilStartResult {
    exitCode: number;
    message: string;
    runId?: string;
    runDir?: string;
}
export declare function startCouncilRun(options: CouncilStartOptions): CouncilStartResult;
export interface CouncilWaitResult {
    exitCode: number;
    message: string;
}
export declare function waitCouncilRun(options: {
    runDir: string;
    timeoutSec?: number;
    pollMs?: number;
}): Promise<CouncilWaitResult>;
export type CouncilRunState = {
    state: 'running';
} | {
    state: 'done';
    status: string;
} | {
    state: 'error';
    message: string;
};
export declare function councilRunStatus(runDir: string): CouncilRunState;
export declare function councilCommand(): Command;
