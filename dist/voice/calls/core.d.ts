import type { CallPolicy } from './config.js';
export type CallState = 'initiated' | 'ringing' | 'answered' | 'completed' | 'failed';
export type CallMode = 'classic' | 'realtime';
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
}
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
    /** What the callee just said, or null when the call has just been answered. */
    heard: string | null;
    policy: CallPolicy;
}
export interface CallManagerOptions {
    provider: CallProvider;
    store: CallStore;
    from?: string;
    defaultPolicy: CallPolicy;
    staleCallReaperSeconds: number;
    /** Writes the next spoken line of the agent. Runs only when the policy allows the agent to answer on its own. */
    consult: (input: ConsultInput) => Promise<string>;
    now?: () => number;
    newId?: () => string;
}
export declare class CallManager {
    private readonly options;
    private readonly now;
    private readonly newId;
    constructor(options: CallManagerOptions);
    initiate(input: {
        to: string;
        task: string;
        policy?: CallPolicy;
        mode?: CallMode;
    }): Promise<CallRecord>;
    /** Hangs up a call that was ended before the provider's id was known. A failed hangup leaves it failed, so `end` can retry. */
    private hangUpLate;
    get(callId: string): CallRecord;
    /** Moves a call to a new state from the provider or the receiver. A finished call only records that it was hung up. */
    setState(callId: string, state: CallState, options?: {
        providerCallId?: string;
        failure?: string;
        hungUp?: boolean;
    }): CallRecord;
    /** Adds the owner's steering note; later turns read it with the brief. */
    steer(callId: string, note: string): CallRecord;
    /**
     * One turn. The callee's words (null when the call has just been answered) go to the agent, which writes the next line
     * when the policy allows it. Returns the line to speak, or an empty string when the agent stays silent.
     */
    hear(callId: string, heard: string | null): Promise<string>;
    /**
     * The realtime session asks the agent a question (agent_consult). Refused when the call's policy is none. The answer goes
     * back to the session and is not written to the transcript, which the session does not produce.
     */
    consult(callId: string, question: string): Promise<string>;
    /** Speaks a line on the call through the provider, without writing it to the transcript. */
    sayOnCall(callId: string, text: string): Promise<void>;
    /** An open call that takes single lines. On a realtime call a line would replace the media stream and so end the call. */
    private speakable;
    /** Says the owner's own line on the call, verbatim, and records it as the owner's. */
    speak(callId: string, text: string): Promise<CallRecord>;
    /**
     * Hangs up and marks the call completed. A failed call that can still be connected is hung up too, and stays failed.
     * A failed hangup leaves the call as it was.
     */
    end(callId: string): Promise<CallRecord>;
    /** Every call, in the order they were first written, after the reaper has run. */
    list(): CallRecord[];
    /** Marks the calls that nobody answered within the reaper time as failed:stale. Returns how many. */
    reap(): number;
    private append;
    private write;
    private stamp;
}
/** The text the owner's panel receives: the state and the transcript, in order. */
export declare function formatCallReport(record: CallRecord): string;
export declare function reason(error: unknown): string;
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
