import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import type { CallManager, CallProvider, CallTarget } from './core.js';
export declare function twilioSignature(authToken: string, url: string, params: Readonly<Record<string, string>>): string;
export declare function verifyTwilioSignature(authToken: string, url: string, params: Readonly<Record<string, string>>, header: string | undefined): boolean;
export declare function xmlEscape(text: string): string;
/**
 * Speaks `spoken` (when not empty) and listens for the callee's answer, which comes back to `actionUrl`. Silence comes back
 * too: without actionOnEmptyResult Twilio would go on to the next instruction, and with none left it ends the call.
 */
export declare function gatherTwiml(actionUrl: string, language: string, spoken: string): string;
export declare function hangupTwiml(): string;
/** Connects the call to the realtime media WebSocket. */
export declare function streamTwiml(mediaUrl: string): string;
/** The address Twilio calls for the TwiML of a call. The public base has no trailing slash. */
export declare function twilioAnswerPath(callId: string): string;
export declare function mediaPath(streamSecret: string): string;
/** The WebSocket address of the media stream: the public base with the wss scheme and the media path. */
export declare function mediaUrl(publicBaseUrl: string, streamSecret: string): string;
export interface TwilioSettings {
    accountSid: string;
    authToken: string;
    from: string;
    publicBaseUrl: string;
    language: string;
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
}
/**
 * The answer, gather and status webhook of a call. A bad signature is refused with 403 before anything is read from the call.
 * The first request answers the call and the agent opens it. A gather with speech is one turn. A gather with no speech
 * keeps listening without a new turn, and a redelivered webhook gets the response of the first one. The status of an ended call ends the record without a turn. A turn that fails ends the call with failed:turn.
 */
export declare function handleTwilioWebhook(deps: TwilioWebhookDeps, request: IngressRequest, params: Readonly<Record<string, string>>): Promise<IngressResult>;
