/**
 * The model part of a cron job (`omc cron add --prompt-file`): one `claude -p` call per run that printed output.
 *
 * The script's output is the model's input, so it is untrusted. The model gets only the tools in WAKE_TOOLS (read-only), no
 * MCP servers, no settings and no slash commands (ISOLATED_ARGS), and the output reaches it inside an untrusted-content
 * envelope. Every call is booked in a cost ledger per job (`<name>.runs.jsonl`), and a lock per job keeps two runs apart.
 * cron.ts decides when a run happens and where its result goes; this module starts the model and keeps the books.
 */
export declare const WAKE_TOOLS: readonly ["Read", "Grep", "Glob"];
export declare const WAKE_DEFAULT_MAX_TURNS = 5;
export interface CronWake {
    /** Random id of this wake job. The cost ledger counts the runs of this id, so a job removed and added again starts with a new budget. */
    id: string;
    /** Prompt file relative to the project, inside .omc/cron-scripts; its text is the prompt, the script output follows it. */
    promptFile: string;
    /** From this instant (ISO 8601) the job runs nothing, not even its script. */
    until: string;
    /** Budget of one model call (claude --max-budget-usd). */
    maxUsd: number;
    /** Budget of all model calls of this job together, from the cost ledger. */
    maxTotalUsd: number;
    /** A non-empty subset of WAKE_TOOLS. */
    tools: string[];
    /** Turns of one model call (claude --max-turns). */
    maxTurns: number;
    /** The claude binary that `add` found; a run starts this file, not whatever is on PATH then. */
    claude: string;
}
export type WakeCheck = {
    ok: true;
    wake: CronWake;
} | {
    ok: false;
    reason: string;
};
/** One row of the cost ledger: a call is `started` (reserving maxUsd) and then `done` (with its cost, when claude reported one). */
export type WakeLedgerRow = {
    event: 'started';
    job: string;
    run: string;
    maxUsd: number;
    at: string;
} | {
    event: 'done';
    job: string;
    run: string;
    total_cost_usd?: number;
    at: string;
};
/**
 * Checks a wake object as `add` wrote it or as `run` reads it from jobs.json. The tools are checked again at every run: a
 * registry edited by hand cannot grant Bash, Edit or Write.
 */
export declare function checkWake(value: unknown): WakeCheck;
/** The claude binary that `add` stores: the same search as the provider launchers (OMC_PROVIDER_CLAUDE_BIN first). */
export declare function resolveWakeClaude(env?: NodeJS.ProcessEnv): string | null;
/** The environment of a model call: the same cleaning as the other one-shot calls, the login token of claude kept, and the node directory first on PATH. */
export declare function wakeEnv(env: NodeJS.ProcessEnv, execPath: string): NodeJS.ProcessEnv;
/** The arguments of one call. The order is fixed: the run tests compare it exactly. */
export declare function wakeArgs(wake: CronWake): string[];
/** The stdin of one call: the prompt file's text, then the script output inside the untrusted-content envelope. */
export declare function wakeInput(prompt: string, output: string): string;
/** The program and arguments that start the claude of a wake job on `platform`; a Windows .cmd shim is started through node. */
export declare function wakeInvocation(wake: CronWake, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): {
    file: string;
    args: string[];
};
/** Usage is compared in micro-dollars: a sum of cents-sized costs drifts in floating point. */
export declare function overBudget(spentUsd: number, maxUsd: number, maxTotalUsd: number): boolean;
/**
 * USD spent by the runs of one wake job. A run counts the cost claude reported; a run without one, or one with no `done` row
 * (its process was killed), counts the maxUsd it reserved. An unreadable row is an error: the caller must not call the model.
 */
export declare function wakeSpentUsd(ledger: string, jobId: string): {
    ok: true;
    spent: number;
} | {
    ok: false;
    reason: string;
};
/** Books one row of the cost ledger. A row that cannot be written throws: no call may follow a `started` row that is missing. */
export declare function appendWakeRow(ledger: string, row: WakeLedgerRow): void;
/**
 * Takes the lock of one wake job. A lock whose owner (PID and start identity) is gone is replaced; a live owner keeps it, and
 * the caller then runs nothing. Returns the release function, or null when the job is held.
 */
export declare function takeWakeLock(ledger: string): (() => void) | null;
interface WakeReplyOk {
    ok: true;
    text: string;
    totalCostUsd?: number;
}
interface WakeReplyFailed {
    ok: false;
    reason: string;
    totalCostUsd?: number;
}
export type WakeReply = WakeReplyOk | WakeReplyFailed;
/**
 * One model call in `cwd`, with `input` on stdin. Never rejects: a start error, a timeout and a failed run all come back as a
 * failed reply, which the caller sends as an alert.
 */
export declare function callWake(wake: CronWake, input: string, cwd: string): Promise<WakeReply>;
export {};
