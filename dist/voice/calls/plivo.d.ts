import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import { type CallManager, type CallProvider, type CallTarget } from './core.js';
/** The V3 signature for one request. `params` is the form body of a POST; a GET has none. */
export declare function plivoSignature(authToken: string, url: string, nonce: string, params: Readonly<Record<string, string>> | undefined): string;
/** Checks the header against the signature. The header may list several signatures, separated by commas. */
export declare function verifyPlivoSignature(authToken: string, url: string, nonce: string | undefined, params: Readonly<Record<string, string>> | undefined, header: string | undefined): boolean;
export interface PlivoSettings {
    authId: string;
    authToken: string;
    from: string;
    publicBaseUrl: string;
    language: string;
    apiBase?: string;
    fetchFn?: typeof fetch;
}
export declare class PlivoProvider implements CallProvider {
    private readonly settings;
    readonly name = "plivo";
    private readonly apiBase;
    private readonly fetchFn;
    constructor(settings: PlivoSettings);
    /** The request UUID stands for the call until the answer webhook reports the call UUID. */
    initiate(request: {
        callId: string;
        to: string;
        from?: string;
    }): Promise<{
        providerCallId: string;
    }>;
    hangup(target: CallTarget): Promise<void>;
    say(target: CallTarget, text: string): Promise<void>;
    private request;
}
export interface PlivoWebhookDeps {
    manager: CallManager;
    authToken: string;
    publicBaseUrl: string;
    language: string;
    /** How long the webhook waits for its turn before it answers with a wait. Defaults to WEBHOOK_WAIT_MS. */
    waitMs?: number;
}
/**
 * The answer webhook. A bad signature is refused with 403. The first answer binds the call UUID and starts the opening turn.
 * The answer XML waits for the turn for the webhook wait: a finished line is spoken in it, and a turn still running holds the
 * call with a wait and a redirect back to this address. A repeated request starts no second turn and speaks a finished line at
 * most once. The hangup callback ends the record: a call that Plivo reports as anything but completed, such as busy or
 * timeout, has failed.
 */
export declare function handlePlivoWebhook(deps: PlivoWebhookDeps, request: IngressRequest, params: Readonly<Record<string, string>>): Promise<IngressResult>;
