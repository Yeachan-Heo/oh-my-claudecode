/**
 * Phase reactions. The reaction on the message that started a turn shows the turn's phase: Reading, Searching,
 * Running, Editing, Done, Failed or Stopped. The reply daemon follows the turn's progress.jsonl rows (channel stream,
 * written by the hooks) and changes the reaction through the `react` action. Only the phase name is sent, never a
 * tool argument. Used only with OMC_CHANNEL_MEDIA=1.
 *
 * The phase of a row follows the tools the hooks name: Read to Reading, Glob and Grep to Searching, Bash to Running,
 * Edit and Write to Editing; end is Done, error is Failed and interrupt (Escape) is Stopped.
 */
export type Phase = "reading" | "searching" | "running" | "editing" | "done" | "failed" | "stopped";
/** The chat platforms that take a reaction. */
export type ReactionPlatform = "telegram" | "discord-bot" | "slack-bot";
/** The fields of a progress row this module reads. `ts` is the ISO time the hook wrote the row. */
export interface PhaseRow {
    kind: string;
    tool?: string;
    ts?: string;
}
/** The reaction phase a row moves to, or null when the row keeps the phase. */
export declare function phaseOfRow(row: PhaseRow): Phase | null;
/** The reaction that shows `phase` on `platform`. */
export declare function reactionEmoji(platform: ReactionPlatform, phase: Phase): string;
/**
 * The reaction that confirms an injected reply on Discord and Slack while phase reactions are on. It is not a phase
 * emoji: the first phase replaces it, so the confirmation never reads as Done.
 */
export declare const INJECTION_REACTIONS: Readonly<Record<"discord-bot" | "slack-bot", string>>;
/**
 * Applies phases one at a time. A send in flight is not interrupted: the phases that come meanwhile are merged, and
 * only the latest one is sent after it. A phase whose send failed is not sent again.
 */
export declare class PhaseReactor {
    private readonly send;
    private readonly onError;
    private desired;
    private applied;
    private inFlight;
    constructor(send: (phase: Phase) => Promise<void>, onError?: (error: unknown) => void);
    /** Asks for `phase`. The send starts now when none is in flight. */
    setPhase(phase: Phase): void;
    /** Resolves when no send is in flight. */
    idle(): Promise<void>;
    private pump;
}
/** Options of followTurnPhases. */
export interface FollowOptions {
    progressPath: string;
    /** Rows written before this time (ms since the epoch) belong to earlier turns and are skipped. */
    since: number;
    /**
     * False for a reply written into a turn already running (an answer to AskUserQuestion): its rows are that
     * turn's rows, with no start row first. Default true.
     */
    awaitStart?: boolean;
    /** Receives the phase of each row that has one, in the order the rows were written. */
    setPhase: (phase: Phase) => void;
    /** How often the file is read. Default 300 ms. */
    intervalMs?: number;
    /** The follow ends after this long with no new row in the progress file. Default 60 minutes. */
    idleTimeoutMs?: number;
}
/** How long the daemon waits, after an injection, for the hook's pointer to the progress file. */
export declare const POINTER_WAIT_MS = 30000;
/**
 * Reads the progress file of a turn and reports the phase of each row of the turn, in file order. The turn's rows
 * start at its start row written at or after `since`: rows before it belong to an earlier turn and are not taken.
 * The follow ends at the end, error or interrupt row, at a start row that follows a row of this turn, or when the file has not grown for `idleTimeoutMs`. A long turn
 * that keeps writing rows is followed to its end. Returns the function that ends the follow early.
 */
export declare function followTurnPhases(options: FollowOptions): () => void;
/**
 * The progress file of a session, waiting up to `waitMs` for the hook's pointer to it. The hook writes the pointer when
 * the injected prompt starts its turn, which is after the injection. Null when the pointer never appears.
 */
export declare function waitForPointerProgressPath(sessionId: string, waitMs: number, intervalMs?: number): Promise<string | null>;
/**
 * The progress file of a session, from the pointer that the hooks leave in the global state root
 * (channel-stream/<session id>.json), or null when there is no pointer or the session id is not a plain name.
 */
export declare function pointerProgressPath(sessionId: string): string | null;
