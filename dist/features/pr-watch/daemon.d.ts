/**
 * The PR watch daemon: every cycle reads the watched PRs, turns the reads into events and stores them as pending.
 * Delivery is not here: the hooks and the wake script claim the pending events (store.ts claimPending).
 */
import { type BudgetGate } from './budget.js';
import { type GhRunner } from './gh.js';
export interface PrWatchConfig {
    readonly cycleMs: number;
    readonly limit: number;
    readonly budgetReserve: number;
}
/** State the loop keeps between cycles: the rotating window, the error backoff and one budget gate per GitHub host. */
export interface DaemonState {
    offset: number;
    errors: number;
    budgets: Record<string, BudgetGate>;
}
export interface PrWatchCycleContext {
    readonly root: string;
    readonly config: PrWatchConfig;
    readonly runGh: GhRunner;
    readonly headOf: (cwd: string) => Promise<string | undefined>;
    readonly nowMs: () => number;
    readonly log: (entry: Record<string, unknown>) => void;
}
export interface CycleReport {
    readonly polled: number;
    readonly skipped?: 'budget';
}
/**
 * Environment of the detached daemon: the allowlist only, so no other secret reaches it. Passed through childEnv(), which
 * keeps the Windows exe-search guard (NoDefaultCurrentDirectoryInExePath) in the child, since gh runs in the watched repo.
 */
export declare function createPrWatchDaemonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
/** The switch: the watch is off unless OMC_PR_WATCH is exactly 1. */
export declare function prWatchEnabled(env: NodeJS.ProcessEnv): boolean;
export declare function readPrWatchConfig(env: NodeJS.ProcessEnv): PrWatchConfig;
/** Longest a wake hook waits before it exits with 0. The host allows a Stop hook 3600 s, so the default stays under it. */
export declare function readWakeMaxMs(env: NodeJS.ProcessEnv): number;
export declare function createDaemonState(): DaemonState;
/** One pass over the watched PRs. A PR that fails to read is logged and skipped; the next cycle tries it again. */
export declare function runPrWatchCycle(ctx: PrWatchCycleContext, state: DaemonState): Promise<CycleReport>;
/** The loop of the detached process: a cycle every cycleMs, and after an error an exponential wait up to 5 minutes. */
export declare function runDaemonLoop(root: string, env: NodeJS.ProcessEnv): Promise<void>;
/** Entry point of the detached process: the root and the environment are the ones it was started with. */
export declare function runDaemonProcess(): Promise<void>;
/**
 * The start time of a process, so a pid the OS later hands to another process is not taken for the daemon.
 * Linux reads /proc, Windows asks PowerShell, other systems ask ps. Undefined when it cannot be read.
 */
export declare function processStartToken(pid: number): string | undefined;
export interface DaemonStatus {
    readonly running: boolean;
    readonly pid?: number;
}
export declare function prWatchDaemonStatus(root?: string): DaemonStatus;
export interface DaemonResult {
    readonly success: boolean;
    readonly message: string;
    readonly pid?: number;
}
/**
 * Starts the detached daemon. The child imports the compiled module (modulePath), so the default is the dist/ file
 * next to this one; tests pass the dist path explicitly.
 */
export declare function startPrWatchDaemon(root: string, env: NodeJS.ProcessEnv, options?: {
    modulePath?: string;
}): DaemonResult;
export declare function stopPrWatchDaemon(root?: string): DaemonResult;
