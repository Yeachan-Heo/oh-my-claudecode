/**
 * `omc ralph loop "<task>"` — iterate ralph with a fresh context per session.
 *
 * Each iteration runs two headless sessions: a worker (the ralph skill under
 * the AFK permission profile), then a read-only reviewer. The loop state lives
 * in files under `.omc/ralph-loop/<loop-id>/`. The layout follows goose's
 * ralph-loop tutorial (goose/documentation/docs/tutorials/ralph-loop.md,
 * Apache-2.0). The SHIP gate is an addition: a SHIP ends the loop only when
 * `omc ralph verify` passes for the iteration's session, with every PRD gate command exiting 0.
 *
 * Exit codes: 0 a SHIP the gate verified, 1 iteration limit or a failed
 * session, 2 the worker wrote RALPH-BLOCKED.md. A SIGINT, SIGTERM or SIGHUP
 * during a session kills that session's process tree and exits with 128 plus
 * the signal number.
 */
import type { Command } from 'commander';
import { type PRD } from '../../hooks/ralph/prd.js';
export declare const RALPH_LOOP_DEFAULT_MAX_ITERATIONS = 10;
/** Hard ceiling on iterations, whatever --max-iterations asks for. */
export declare const RALPH_LOOP_MAX_ITERATIONS = 20;
export declare const RALPH_BLOCKED_FILENAME = "RALPH-BLOCKED.md";
type Verdict = 'SHIP' | 'REVISE';
/** What the SHIP gate needs, read once before the first session. */
export interface LoopGate {
    /** The PRD's feedbackCommands through the gate's boundary check; the SHIP gate runs exactly these. */
    commands: string[];
    /** The PRD as it stood before the loop: the reviewer's acceptance criteria. Null when there is none. */
    prd: PRD | null;
    /** Why the loop must not start. */
    error?: string;
}
export interface ReviewJudgment {
    verdict: Verdict;
    /** The reviewer's output without the verdict line, or the reason a verdict was missing. */
    notes: string;
}
/**
 * The ralph-specific pieces the loop drives. Passed in by the command
 * registration in ralph.ts so this module does not import it back.
 */
export interface RalphLoopDeps {
    /** Argv (command excluded) for one headless worker session: ralph's AFK profile. */
    workerArgv: (task: string, sessionId: string) => string[];
    /** Materializes the ralph skill into the project before the first session. */
    prepareSkill: (directory: string) => {
        status: string;
        path: string;
    } | null;
    /** The SHIP gate's inputs, read once before the first session: a worker can rewrite the PRD later. */
    gateCommands: (directory: string) => LoopGate;
    /** `omc ralph verify` for one session, run with the gate commands. Its console output is captured as the gate report. */
    verify: (sessionId: string, directory: string, commands: string[]) => number;
    /** Env var that pins a session's own `omc ralph verify` to no commands (ralph's AFK feedback env). */
    feedbackEnv: string;
}
export interface SessionRun {
    stdout: string;
    failure?: string;
}
export declare function ralphLoopCommand(cmd: Command, deps: RalphLoopDeps): Command;
/**
 * Copy the PRD and the verify baseline from one session directory to another.
 * A file the target already has is kept, never overwritten. Each copy is staged
 * and then linked into place, so a reader never sees a partly written file.
 */
export declare function carryLoopState(directory: string, fromSessionId: string, toSessionId: string): void;
/**
 * Reads the last VERDICT line of a reviewer's output; the other lines are the
 * notes. Output without a VERDICT line is REVISE, so a silent reviewer never
 * ends the loop.
 */
export declare function parseReviewVerdict(output: string): ReviewJudgment;
/**
 * Unset or empty means the default bound; `0` means no bound; any other value must be a whole number of seconds up to the
 * largest setTimeout accepts. Null for anything else.
 */
export declare function parseSessionTimeoutMs(raw: string | undefined): number | undefined | null;
/**
 * The argv and stdin for `claude` on Windows. The npm-installed claude is a .cmd shim, which CreateProcess cannot start, so it runs
 * through cmd.exe with the prompt on stdin, the way defaultSpawnFn runs it for the factory chain.
 */
export declare function claudeCmdInvocation(args: string[]): {
    file: string;
    args: string[];
    input: string | undefined;
};
/**
 * Runs one headless claude session and resolves with its stdout and the failure that ended it, if any.
 * On POSIX the session leads its own process group, so a timeout, the stdout cap or a signal to the loop kills the whole tree.
 * A signal to the loop also ends the loop with exit code 128 plus the signal number; the handlers are removed when the session ends.
 */
export declare function runClaudeSession(bin: string, args: string[], directory: string, env: NodeJS.ProcessEnv, timeoutMs: number | undefined): Promise<SessionRun>;
export {};
