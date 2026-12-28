export declare const CALL_PROVIDERS: readonly ["mock", "twilio", "telnyx", "plivo"];
export type CallProviderName = (typeof CALL_PROVIDERS)[number];
/** What the agent may do on a call: `none` speaks only the owner's lines, the others let the agent answer on its own. */
export declare const CALL_POLICIES: readonly ["none", "safe-read-only", "owner"];
export type CallPolicy = (typeof CALL_POLICIES)[number];
export interface CallsConfig {
    provider: CallProviderName;
    /** Public https address of the receiver, as the provider reaches it (a tunnel the owner runs). Not needed for `mock`. */
    publicBaseUrl?: string;
    /** Local port of the receiver on 127.0.0.1. */
    port: number;
    /** Caller ID in E.164. */
    from?: string;
    /** Twilio Account SID, Plivo Auth ID or Telnyx connection ID, depending on the provider. */
    accountId?: string;
    /** Base64 Ed25519 public key of the Telnyx account, for the webhook signature. */
    telnyxPublicKey?: string;
    /** Speech language for Twilio TwiML, such as en-US. */
    language: string;
    /** Policy of a call that does not name one. */
    defaultPolicy: CallPolicy;
    /** A call with no answer for this long is marked failed:stale. */
    staleCallReaperSeconds: number;
    /** Model of the realtime voice session. */
    realtimeModel: string;
    /** Responses model that answers the agent_consult calls of a realtime session. */
    consultModel: string;
}
export declare function voiceCallEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function callsConfigPath(): string;
/** Reads and checks the calls file. Unknown or malformed values are refused by name. */
export declare function readCallsConfig(file?: string): CallsConfig;
