import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import type { CallManager, CallProvider, CallTarget } from './core.js';
export declare function verifyTelnyxSignature(input: {
    publicKey: string;
    timestamp: string | undefined;
    signature: string | undefined;
    body: string;
    nowSeconds: number;
}): boolean;
export interface TelnyxSettings {
    apiKey: string;
    connectionId: string;
    from: string;
    publicBaseUrl: string;
    language: string;
    apiBase?: string;
    fetchFn?: typeof fetch;
}
export declare class TelnyxProvider implements CallProvider {
    private readonly settings;
    readonly name = "telnyx";
    private readonly apiBase;
    private readonly fetchFn;
    constructor(settings: TelnyxSettings);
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
export interface TelnyxWebhookDeps {
    manager: CallManager;
    publicKey: string;
    language: string;
    now?: () => number;
}
/**
 * The Call Control webhook. `call.answered` starts the opening turn and answers Telnyx at once; the finished line is spoken
 * over the call control API when the turn ends. An answer for a call that already ended hangs up its leg. `call.hangup` marks
 * the call completed. Other events are accepted and ignored. A wrong or stale signature is refused with 403, before the body is read.
 */
export declare function handleTelnyxWebhook(deps: TelnyxWebhookDeps, request: IngressRequest, rawBody: string): Promise<IngressResult>;
