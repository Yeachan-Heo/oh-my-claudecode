import type { PaneClass } from './classify.js';
import type { PaneSendOutcome } from '../features/rate-limit-wait/tmux-detector.js';
export declare const OPERATE_DEFAULTS: {
    readonly maxIterations: 10;
    readonly maxRepairsPerClass: 3;
    readonly maxRepairs: 8;
};
export type OperateStatus = 'running' | 'complete' | 'completed_unverified' | 'budget_exhausted' | 'blocked' | 'awaiting_input' | 'owner_confirmation_required' | 'pane_dead' | 'window_closed' | 'stopped';
/** Statuses after which a run does not continue. Every other status can be resumed. */
export declare const TERMINAL_STATUSES: readonly OperateStatus[];
export interface OperateState {
    id: string;
    goal: string;
    status: OperateStatus;
    reason: string | null;
    paneId: string;
    panePid: string;
    /** The tmux server socket the pane lives on (`-S`), or null for the default server. */
    tmuxSocket: string | null;
    sessionId: string;
    transcriptPath: string | null;
    promptSent: boolean;
    iteration: number;
    maxIterations: number;
    maxRepairsPerClass: number;
    maxRepairs: number;
    repairs: {
        total: number;
        byClass: Partial<Record<PaneClass, number>>;
    };
    lastClass: PaneClass | null;
    lastSend: PaneSendOutcome | null;
    resumedBy: 'daemon' | 'operate' | null;
    /** When the last resume sequence was delivered (ms since epoch), or null when none is pending. Kept while the limit screen is gone, so a limit back within the retry window is not answered again; cleared by `resume`. */
    resumeSentAt: number | null;
    /** The program that holds the pane's terminal when the loop started (see paneProviderIdentity), or null when it could not be told. */
    paneIdentity: string | null;
    noFinalize: boolean;
    restart: boolean;
    /** Pid of the process that drives the run now, or null when no loop runs it. Read with the boot id to tell it is live. */
    loopPid: number | null;
    /** Boot id of the machine where `loopPid` was recorded (null where the machine has none). */
    loopBootId: string | null;
    /** When the pane content and the transcript last changed, as the loop saw them (ms since epoch). */
    watch: {
        contentHash: string | null;
        contentSince: number;
        transcriptKey: string | null;
        transcriptSince: number;
    };
    createdAt: string;
    updatedAt: string;
}
export interface NewOperateState {
    goal: string;
    paneId: string;
    panePid: string;
    tmuxSocket: string | null;
    sessionId: string;
    transcriptPath: string | null;
    maxIterations: number;
    maxRepairsPerClass: number;
    maxRepairs: number;
    noFinalize: boolean;
    restart: boolean;
}
export declare function newOperateId(): string;
export declare function createOperateState(init: NewOperateState, id?: string): OperateState;
export declare function operateStateDir(omcRoot: string): string;
export declare function readOperateState(omcRoot: string, id: string): OperateState | null;
export declare function saveOperateState(omcRoot: string, state: OperateState): void;
/**
 * Asks the loop of a run to end at its next observation. The request is a file of its own that only stop writes and
 * only the loop and resume read or remove, so a stop never rewrites the state a running loop is saving.
 */
export declare function requestOperateStop(omcRoot: string, id: string): void;
export declare function isOperateStopRequested(omcRoot: string, id: string): boolean;
/**
 * Stores a state for a new observation window: the stop request is cleared and the window counts from zero again, so a
 * run that closed its window gets a full window. Repairs and their budgets carry over. For `omc operate resume`.
 */
export declare function resumeOperateState(omcRoot: string, state: OperateState): void;
/** The boot id of this machine (Linux), or null where there is none. A pid is only meaningful within one boot. */
export declare function currentBootId(): string | null;
/**
 * Whether the loop that a run records is still running: its pid exists and, where the machine has a boot id, it was
 * recorded in this boot. A pid recorded by another boot says nothing about the present.
 */
export declare function operateLoopLive(state: OperateState): boolean;
/** Every saved run, the most recently updated first. */
export declare function listOperateStates(omcRoot: string): OperateState[];
