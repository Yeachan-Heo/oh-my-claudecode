import type { CallPolicy } from './config.js';
/** One turn as the call hands it to the agent. */
export interface FastTurnInput {
    heard: string | null;
    opening: boolean;
    notes: readonly string[];
    ownerLines: readonly string[];
    previousHeard?: string;
}
export interface FastReply {
    spoken: string;
    truncated: boolean;
    firstTextMs: number;
    totalMs: number;
    /** Set only when the agent ends the call with this reply: the spoken line is the farewell. */
    hangup?: boolean;
}
export interface FastTurn {
    /** No onText after this. An interrupt goes to claude once; the next turn waits for the result and for the answer to it. */
    cancel(): void;
    /**
     * True once claude has written any text for this turn. Claude keeps a turn it has begun in its memory; before that it forgets it.
     * A delta that is still in flight after a cut is not spoken, but claude keeps it, so the cut turn's words may reach it twice:
     * giving the words back only after the result would close that gap and delay every cut turn.
     */
    readonly textStarted: boolean;
    readonly done: Promise<FastReply | 'cancelled'>;
}
export interface FastAgent {
    turn(input: FastTurnInput, onText: (chunk: string) => void): FastTurn;
    onExit(listener: (reason: string) => void): void;
    close(): void;
}
export interface FastAgentOptions {
    task: string;
    /** The owner's standing instructions for the call. They go in the first message on stdin, never in argv. */
    instructions?: string;
    policy: Exclude<CallPolicy, 'none'>;
    model: string;
    firstTextMs?: number;
    resultMs?: number;
}
export type StartFastAgent = (options: FastAgentOptions) => Promise<FastAgent>;
/**
 * Starts one `claude` process for a call. Resolves on spawn. A spawn failure, such as a missing claude program, rejects
 * with the error from spawn itself, so its `code` and `syscall` are kept for the caller.
 */
export declare const startFastAgent: StartFastAgent;
