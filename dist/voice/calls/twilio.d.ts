import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import { type CallMode, type CallPolicy } from './config.js';
import { type CallManager, type CallProvider, type CallTarget } from './core.js';
/** The path prefix of the relay WebSocket of a fast call. The call's stream secret follows it. */
export declare const RELAY_PATH_PREFIX = "/voice/relay/";
/** The path prefix of the media stream WebSocket of a stream call. The call's stream secret follows it. */
export declare const STREAM_PATH_PREFIX = "/voice/stream/";
export declare function twilioSignature(authToken: string, url: string, params: Readonly<Record<string, string>>): string;
export declare function verifyTwilioSignature(authToken: string, url: string, params: Readonly<Record<string, string>>, header: string | undefined): boolean;
export declare function xmlEscape(text: string): string;
/** Speaks `spoken` (when not empty) in `language` and `voice`, then listens for the callee's answer, which comes back to `actionUrl`. */
export declare function gatherTwiml(actionUrl: string, language: string, voice: string | undefined, spoken: string): string;
export declare function hangupTwiml(): string;
/** Connects the call to the realtime media WebSocket. */
export declare function streamTwiml(mediaUrl: string): string;
/** The address Twilio calls for the TwiML of a call. The public base has no trailing slash. */
export declare function twilioAnswerPath(callId: string): string;
/** The address Twilio reports the status of a call to: the signed answer address, marked as a status report. */
export declare function twilioStatusPath(callId: string): string;
export declare function mediaPath(streamSecret: string): string;
/** The WebSocket address of the media stream: the public base with the wss scheme and the media path. */
export declare function mediaUrl(publicBaseUrl: string, streamSecret: string): string;
/** The WebSocket address of the relay of a fast call: the public base with the wss scheme and the relay path. */
export declare function relayUrl(publicBaseUrl: string, streamSecret: string): string;
/** The WebSocket address of the live stream of a stream call: the public base with the wss scheme and the stream path. */
export declare function streamUrl(publicBaseUrl: string, streamSecret: string): string;
/** The TwiML that connects a stream call to the live stream at `url`. When the stream ends, Twilio calls `actionUrl`. */
export declare function liveStreamTwiml(url: string, actionUrl: string): string;
/** The address Twilio sends the end of a relay session to: the answer address, marked as a relay report. */
export declare function twilioRelayActionPath(callId: string): string;
/**
 * The TwiML that hands a fast call to the ConversationRelay at `url`. When the relay session ends, Twilio calls `actionUrl`.
 * The transcription provider is named only when the calls file sets one.
 */
export declare function relayTwiml(url: string, actionUrl: string, settings: {
    language: string;
    transcriptionProvider?: string;
}): string;
export interface TwilioSettings {
    accountSid: string;
    authToken: string;
    from: string;
    publicBaseUrl: string;
    language: string;
    /** The Say voice, such as Polly.Ewa. Sent with the language; without it Twilio uses the account's default voice. */
    voice?: string;
    /** The REST host. The tests point it at a local server. */
    apiBase?: string;
    fetchFn?: typeof fetch;
}
export declare class TwilioProvider implements CallProvider {
    private readonly settings;
    readonly name = "twilio";
    private readonly apiBase;
    private readonly fetchFn;
    constructor(settings: TwilioSettings);
    initiate(request: {
        callId: string;
        to: string;
        from?: string;
        /** Longest the call may last, in seconds. Sent to Twilio only when given. */
        timeLimitSeconds?: number;
    }): Promise<{
        providerCallId: string;
    }>;
    hangup(target: CallTarget): Promise<void>;
    say(target: CallTarget, text: string): Promise<void>;
    private post;
}
export interface TwilioWebhookDeps {
    manager: CallManager;
    authToken: string;
    publicBaseUrl: string;
    language: string;
    voice?: string;
    /** How long the webhook waits for its turn before it answers with a pause. Defaults to WEBHOOK_WAIT_MS. */
    waitMs?: number;
    /** The Twilio transcription provider of a fast call. Unset: the provider's default. */
    transcriptionProvider?: string;
    /** Answers the calls that come to the Twilio number without a call id, from the owner's number. Unset: those calls get 404. */
    ownerCallback?: OwnerCallback;
}
/**
 * The answer and gather webhook of a call. A bad signature is refused with 403 before anything is read from the call.
 * The first request answers the call and the agent opens it. A gather with speech is one turn. A gather with no speech
 * keeps listening without a new turn. A turn runs in the background: while it runs past the webhook wait, the call is held
 * with a pause and a redirect back to this address, and a redelivered webhook gets the response of the first one and
 * starts no second turn. The status of an ended call ends the record without a turn, on this address too. A turn that fails ends the call with failed:turn.
 * A fast call is answered with the relay TwiML, and a stream call with the live stream TwiML, unless its session cannot go
 * on: then it continues as classic. The end of the session (event=relay) continues a live call as classic, and a call that
 * is classic already is only listened to.
 */
export declare function handleTwilioWebhook(deps: TwilioWebhookDeps, request: IngressRequest, params: Readonly<Record<string, string>>): Promise<IngressResult>;
export interface OwnerCallbackOptions {
    /** The Twilio number the owner calls. A call to any other number is rejected. */
    twilioNumber: string;
    policy: CallPolicy;
    mode: CallMode;
    now?: () => number;
    /** The time before the callback is placed. Defaults to OWNER_CALLBACK_DELAY_MS. */
    delayMs?: number;
    /** Whether external models are refused for this project. Defaults to the same check voice_call makes. */
    externalModelsDisabled?: () => boolean;
}
/**
 * The owner's callback. A call that reaches the Twilio number with no call id gets a busy reject, from the owner's number or
 * from any other. When the owner's number calls, the agent calls it back from the Twilio number after OWNER_CALLBACK_DELAY_MS.
 * One callback runs at a time, the next waits the gap, and the limits per hour and per day come from the call records. Numbers
 * stay out of the log.
 */
export declare class OwnerCallback {
    private readonly manager;
    private readonly ownerNumber;
    private readonly options;
    private readonly timers;
    private readonly now;
    private readonly delayMs;
    private readonly externalDisabled;
    /** When this process made the callback. A record created before it was made by an earlier process. */
    private readonly startedAt;
    private readonly seenCallSids;
    private pending;
    private closed;
    private placing;
    private lastPlacedAt;
    constructor(manager: CallManager, ownerNumber: string, options: OwnerCallbackOptions);
    /** Answers a call that has no call id. Every call gets the busy reject; the owner's first call also schedules a callback. */
    answer(params: Readonly<Record<string, string>>): IngressResult;
    /** The reason a callback is not taken now, or undefined when it may be taken. */
    private refusal;
    /** Keeps the CallSid of an accepted request. The oldest ones go first once the limit is reached. */
    private remember;
    private place;
    /** Hangs up a callback that was placed after close(). A failed hangup is logged without the number. */
    private hangUp;
    /**
     * Stops the owner callback: waiting callbacks are cancelled and no new one is answered. A callback that is being placed is
     * hung up once it is placed; the returned promise settles after that. A callback placed earlier is not hung up here.
     */
    close(): Promise<void>;
    private redact;
}
