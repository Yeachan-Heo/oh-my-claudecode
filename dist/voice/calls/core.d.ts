import { type CallMode, type CallPolicy } from './config.js';
export type { CallMode };
export type CallState = 'initiated' | 'ringing' | 'answered' | 'completed' | 'failed';
export interface Utterance {
    at: string;
    who: 'callee' | 'agent' | 'owner';
    text: string;
}
export interface CallRecord {
    callId: string;
    provider: string;
    to: string;
    task: string;
    policy: CallPolicy;
    mode: CallMode;
    state: CallState;
    /** Set with `failed`: `stale`, `initiate: <reason>`, `turn: <reason>` or `provider: <reason>`. */
    failure?: string;
    providerCallId?: string;
    /** The provider has ended the connection, or was told to. A failed call without it can still be connected. */
    hungUp?: boolean;
    /** Unguessable part of the media WebSocket path, used by the realtime mode only. */
    streamSecret: string;
    createdAt: string;
    updatedAt: string;
    /** Owner steering notes, added to the brief of every later turn. */
    notes: string[];
    transcript: Utterance[];
    /** Gathers in a row that heard nothing on a classic call. */
    silentRounds?: number;
    /** Set when the owner's pane got the report. A call with this mark gets no second report. */
    reportedAt?: string;
    /** Set when a live call moved to classic: the mode it left, why, and when. */
    fallback?: Fallback;
    /** Why the owner's instructions could not be read for the last turn of a call that fell back. Cleared when they read again. */
    instructionsError?: string;
    /** The timing of each fast turn. Only calls that began in a live mode have it. */
    turns?: TurnTiming[];
}
export interface Fallback {
    from: CallMode;
    at: string;
    reason: string;
}
/** Times of one fast turn, in milliseconds from the callee's words. A turn that sent no text has no firstSentMs. */
export interface TurnTiming {
    firstTextMs?: number;
    firstSentMs?: number;
    totalMs: number;
    interrupted?: true;
}
export type SpokenLine = Pick<Utterance, 'who' | 'text'>;
/** What a live session leaves behind when it is closed. */
export interface LiveRest {
    /** Said, not yet in the record. */
    lines: SpokenLine[];
    /** Callee words with no reply yet. Not in lines. */
    unanswered: string | null;
    /** True: the greeting was not spoken. */
    opening: boolean;
    /** True: the callee did not hear the last reply, which the next turn says again. Set only when true. */
    unheard?: boolean;
}
/** The live session of a fast or stream call: the claude process and the line of the call, held by this process. */
export interface LiveCall {
    /** The reason, once the session cannot go on. */
    readonly failed: string | undefined;
    /** Says an owner line. The session writes the line to the record itself, through LiveCallWriter.recordTurn; the manager does not append it. Throws when the session is not connected or is switching. */
    say(text: string): void;
    /** Synchronous and idempotent: a second call returns an empty rest. */
    close(): LiveRest;
}
/** What the live session of a fast or stream call writes to its record. Implemented by CallManager. */
export interface LiveCallWriter {
    get(callId: string): CallRecord;
    list(): CallRecord[];
    setState(callId: string, state: CallState, options?: {
        providerCallId?: string;
        failure?: string;
        hungUp?: boolean;
    }): CallRecord;
    end(callId: string): Promise<CallRecord>;
    recordTurn(callId: string, lines: readonly SpokenLine[], timing?: TurnTiming): void;
    trimLastLine(callId: string, sent: string, heard: string): void;
}
/** The time limit of a stream call, in seconds, that the provider gets as its call length limit. Other calls get none. */
export declare const STREAM_TIME_LIMIT_SECONDS = 660;
export declare class CallStore {
    private readonly file;
    constructor(file: string);
    /** The last snapshot of every call, by call id. */
    load(): Map<string, CallRecord>;
    save(record: CallRecord): void;
}
/** A call as a provider addresses it: ours, and the provider's id once it has one. */
export interface CallTarget {
    callId: string;
    providerCallId: string;
}
/** What a provider needs to place a call. The answer address is built by the provider from its own settings. */
export interface CallProvider {
    readonly name: string;
    initiate(request: {
        callId: string;
        to: string;
        from?: string;
        timeLimitSeconds?: number;
    }): Promise<{
        providerCallId: string;
    }>;
    hangup(target: CallTarget): Promise<void>;
    say(target: CallTarget, text: string): Promise<void>;
}
export interface ConsultInput {
    task: string;
    notes: readonly string[];
    transcript: readonly Utterance[];
    /** What the callee just said, or null when there is no new line. */
    heard: string | null;
    /** True for the first line of a call, when it has just been answered. Defaults to heard === null. */
    opening?: boolean;
    /** What the callee heard of the agent's last reply, when it was cut or not heard: '' = nothing. Undefined when there was no such reply. */
    previousHeard?: string;
    policy: CallPolicy;
    /** The owner's standing instructions. Set only on a turn of a call that fell back to classic from a live mode. */
    instructions?: string;
}
export interface CallManagerOptions {
    provider: CallProvider;
    store: CallStore;
    from?: string;
    defaultPolicy: CallPolicy;
    staleCallReaperSeconds: number;
    /** The longest one turn may run before the call ends as failed:turn. Defaults to TURN_LIMIT_MS. */
    turnLimitMs?: number;
    /** Writes the next spoken line of the agent. Runs only when the policy allows the agent to answer on its own. */
    consult: (input: ConsultInput) => Promise<string>;
    /** Opens the live session of a fast or stream call. Runs after the record is written and before the number is dialled. */
    openLive?: (record: CallRecord) => Promise<LiveCall>;
    /** Reads the owner's standing instructions. Throws when the file cannot be read; the turn then goes without them. */
    readInstructions?: () => string;
    now?: () => number;
    newId?: () => string;
}
/** What a webhook finds of a call's turn. A ready or failed turn is taken once, so its line is spoken once. */
export type TurnState = {
    state: 'none';
}
/** The webhook waited for a turn that another webhook took, or that owner speech dropped. The webhook starts no turn for it. */
 | {
    state: 'gone';
} | {
    state: 'running';
} | {
    state: 'ready';
    spoken: string;
} | {
    state: 'failed';
    error: string;
};
export declare class CallManager implements LiveCallWriter {
    private readonly options;
    private readonly now;
    private readonly newId;
    private readonly turnLimitMs;
    private readonly turns;
    private readonly lives;
    constructor(options: CallManagerOptions);
    initiate(input: {
        to: string;
        task: string;
        policy?: CallPolicy;
        mode?: CallMode;
    }): Promise<CallRecord>;
    /**
     * Hangs up the leg that a webhook names for a call which ended before its id was bound, such as a call whose placing reply was
     * lost. The id is kept first, so a failed hangup can be retried by `end`.
     */
    hangUpEndedLeg(callId: string, providerCallId: string): Promise<CallRecord>;
    /** Hangs up a call that was ended before the provider's id was known. A failed hangup leaves it failed, so `end` can retry. */
    private hangUpLate;
    get(callId: string): CallRecord;
    /** Moves a call to a new state from the provider or the receiver. A finished call only records that it was hung up. */
    setState(callId: string, state: CallState, options?: {
        providerCallId?: string;
        failure?: string;
        hungUp?: boolean;
    }): CallRecord;
    /** Records that the owner's pane got the report of the call. */
    markReported(callId: string): void;
    /** Adds the owner's steering note; later turns read it with the brief. */
    steer(callId: string, note: string): CallRecord;
    /**
     * One turn. The callee's words (null when the call has just been answered) go to the agent, which writes the next line
     * when the policy allows it. Returns the line to speak, or an empty string when the agent stays silent.
     */
    hear(callId: string, heard: string | null, opening?: boolean): Promise<string>;
    /** The next line of an open call when the callee has said nothing new. The line is not written to the transcript: speakAgentLine does that. */
    continueCall(callId: string): Promise<string>;
    /** The callee's words go to the agent, which writes the line. Writes no agent line: the caller decides when it is written. */
    private draft;
    /**
     * The owner's standing instructions for a turn of a call that fell back to classic. A file that cannot be read leaves the turn
     * without them, and the reason goes on the record. The text itself is never stored.
     */
    private instructionsOf;
    private writeAgentLine;
    /**
     * Starts the call's turn in the background, unless one is already running or waiting to be taken: a repeated webhook starts
     * no second turn. The promise settles once the turn has an outcome and never rejects.
     */
    startTurn(callId: string, heard: string | null, previousHeard?: string): Promise<void>;
    /** Waits up to waitMs for the call's turn, then takes its outcome if it has one. A taken outcome is gone, so a line is spoken once. */
    takeTurn(callId: string, waitMs?: number): Promise<TurnState>;
    /** Counts the gathers in a row that heard nothing, or clears the count when the callee spoke. Returns the count. */
    silence(callId: string, spoke: boolean): number;
    /**
     * The realtime session asks the agent a question (agent_consult). Refused when the call's policy is none. The answer goes
     * back to the session and is not written to the transcript, which the session does not produce.
     */
    consult(callId: string, question: string): Promise<string>;
    /** Speaks a line on the call through the provider, without writing it to the transcript. */
    sayOnCall(callId: string, text: string): Promise<void>;
    /** Speaks the agent's line on the call. The transcript gets the line only after the provider accepted it. */
    speakAgentLine(callId: string, text: string): Promise<void>;
    /** An open call that takes single lines. On a realtime call a line would replace the media stream and so end the call. */
    private speakable;
    /** Says the owner's own line on the call, verbatim, and records it as the owner's. A live call says it through its live session. */
    speak(callId: string, text: string): Promise<CallRecord>;
    /**
     * Hangs up and marks the call completed. A failed call that can still be connected is hung up too, and stays failed.
     * A failed hangup leaves the call as it was.
     */
    end(callId: string): Promise<CallRecord>;
    /** Why the live session of a live call cannot go on. A live call that this process holds no session for is reported too. */
    liveFailure(callId: string): string | undefined;
    /** The ids of the calls whose live session this process holds. */
    liveCallIds(): string[];
    /** Adds the lines a fast turn spoke, with the turn's timing. */
    recordTurn(callId: string, lines: readonly SpokenLine[], timing?: TurnTiming): void;
    /** Shortens the agent's last line to what the callee heard before an interrupt. A line nobody heard is dropped. */
    trimLastLine(callId: string, sent: string, heard: string): void;
    /**
     * Moves a live call to classic. One write sets the mode, the fallback and the lines the live session left behind. Then a turn
     * starts: with the unanswered callee line, or as the opening when the greeting was not spoken, or, when the callee did not hear the last reply, to say it again. Otherwise the call only listens.
     * A call that is not fast, or has ended, is returned unchanged.
     */
    fallBackToClassic(callId: string, cause: string): CallRecord;
    /** Every call, in the order they were first written, after the reaper has run. */
    list(): CallRecord[];
    /** Marks the calls that nobody answered within the reaper time as failed:stale. Returns how many. */
    reap(): number;
    private append;
    /** The one place that writes a call. A final state closes its live session, and the lines the session left go in the same write. */
    private write;
    /** Closes the live session of a call, if this process holds one, and returns what it left behind. */
    private closeLive;
    /**
     * Starts the reaper of a live session. It runs once, one second after the reaper time, when the call is past the limit.
     * It is unref'd so that it does not keep the process alive.
     */
    private armReaper;
    private stamp;
}
/** The text the owner's panel receives: the state and the transcript, in order. Live calls add their fallback and turn times. */
export declare function formatCallReport(record: CallRecord): string;
export declare function reason(error: unknown): string;
/** How long a telephony webhook waits for its turn before it answers with a pause and asks again. Twilio times out at 15 s. */
export declare const WEBHOOK_WAIT_MS = 10000;
/** The longest one turn may run. Past it the call ends as failed:turn, with this limit as the reason. */
export declare const TURN_LIMIT_MS = 120000;
/**
 * A provider that places no calls. It records what it was asked, so the flow runs end to end without an account. The name is
 * the provider the call row carries; a provider's webhooks accept only the calls of that provider.
 */
export declare class MockProvider implements CallProvider {
    readonly name: string;
    readonly calls: Map<string, {
        to: string;
        said: string[];
        hungUp: boolean;
    }>;
    constructor(name?: string);
    initiate(request: {
        callId: string;
        to: string;
    }): Promise<{
        providerCallId: string;
    }>;
    hangup(target: CallTarget): Promise<void>;
    say(target: CallTarget, text: string): Promise<void>;
}
