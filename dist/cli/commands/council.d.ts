import { Command } from 'commander';
export interface CouncilFlags {
    mode?: string;
    rounds?: number;
    style?: string;
    critique?: string;
    words?: number;
    goal?: string;
    depth?: string;
    members?: number;
    persona?: string[];
    providers?: string[];
    maxCalls?: number;
    researchFirst?: boolean;
    dryRun?: boolean;
}
export interface CouncilStartOptions {
    cwd: string;
    env: NodeJS.ProcessEnv;
    task: string;
    contextFiles: string[];
    argv: string[];
    flags?: CouncilFlags;
}
export interface CouncilStartResult {
    exitCode: number;
    message: string;
    runId?: string;
    runDir?: string;
}
export interface DebateSettings {
    rounds: number;
    style: string;
    critique: string;
    words: number;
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
