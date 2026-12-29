export declare const CALL_PROVIDERS: readonly ["mock", "twilio", "telnyx", "plivo"];
export type CallProviderName = (typeof CALL_PROVIDERS)[number];
/** What the agent may do on a call: `none` speaks only the owner's lines, the others let the agent answer on its own. */
export declare const CALL_POLICIES: readonly ["none", "safe-read-only", "owner"];
export type CallPolicy = (typeof CALL_POLICIES)[number];
/** How a call talks: `classic` gathers and says lines over REST, `realtime` streams audio to a model, `fast` runs one claude session per call over ConversationRelay, `stream` runs one live voice session per call over a Twilio media stream. */
export declare const CALL_MODES: readonly ["classic", "realtime", "fast", "stream"];
export type CallMode = (typeof CALL_MODES)[number];
/** The modes that hold a live session of claude in this process: a fast or a stream call. */
export declare function isLiveMode(mode: CallMode): boolean;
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
    /** Twilio voice of the TwiML Say, such as Polly.Ewa. A pl-PL call defaults to Polly.Ewa. */
    voice?: string;
    /** Policy of a call that does not name one. */
    defaultPolicy: CallPolicy;
    /** Mode of a call that does not name one. */
    defaultMode: CallMode;
    /** Model of the claude session of a fast call. */
    fastModel: string;
    /** Twilio transcription provider of a fast call, such as Google. Unset: the provider's default. */
    fastTranscriptionProvider?: string;
    /** Absolute path of a text file with the owner's standing instructions for every fast call. Read at each call start. Unset: none. */
    fastInstructionsFile?: string;
    /** A call with no answer for this long is marked failed:stale. */
    staleCallReaperSeconds: number;
    /** Model of the realtime voice session. */
    realtimeModel: string;
    /** Responses model that answers the agent_consult calls of a realtime session. */
    consultModel: string;
    /** Fish voice of a stream call. Required when defaultMode is stream. Kept here, never in code. */
    fishVoiceId?: string;
    /** Fish speech model of a stream call. */
    fishModel: string;
    /** The owner's own number in E.164. A call from it is rejected as busy, and the owner is called back. Unset: off. */
    ownerNumber?: string;
}
export declare function voiceCallEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function callsConfigPath(): string;
/** Reads and checks the calls file. Unknown or malformed values are refused by name. */
export declare function readCallsConfig(file?: string): CallsConfig;
