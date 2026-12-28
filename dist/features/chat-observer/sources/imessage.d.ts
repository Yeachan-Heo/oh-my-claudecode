import type { ChatEvent, ChatSource } from '../types.js';
/**
 * Chat events from a Photon iMessage line over the Photon SDK's gRPC client. The SDK is not a dependency of OMC: it is
 * installed beside the observer's config and passed in as a factory parameter, so tests pass a fake. The event shapes
 * follow the claude-mem iMessage observer (src/integrations/imessage-observer/photon-source.ts, Apache-2.0).
 * The observer only reads; it never sends, reacts or changes a group.
 */
export interface PhotonAttachment {
    fileName?: string;
    mimeType?: string;
    isSticker?: boolean;
    isHidden?: boolean;
}
export interface PhotonEvent {
    type: string;
    chatGuid: string;
    isFromMe: boolean;
    occurredAt: Date;
    actor?: {
        address: string;
    };
    message?: {
        guid: string;
        content: {
            text?: string;
            attachments?: PhotonAttachment[];
        };
        reaction?: unknown;
        isSystemMessage?: boolean;
        isServiceMessage?: boolean;
    };
    messageGuid?: string;
    content?: {
        text?: string;
    };
    reaction?: {
        kind: string;
    };
}
export interface PhotonChat {
    guid: string;
    displayName: string;
    isGroup: boolean;
    participants?: Array<{
        address: string;
    }>;
}
export type PhotonToken = string | (() => Promise<string>);
export interface PhotonLineConfig {
    address: string;
    token: PhotonToken;
    /** How the line is named in logs, for example its phone number. */
    label?: string;
}
export interface PhotonClient {
    messages: {
        subscribeEvents(): AsyncIterable<PhotonEvent>;
    };
    chats: {
        get(guid: string): Promise<PhotonChat>;
    };
    close(): Promise<void>;
}
export interface PhotonSdk {
    createGrpcClient(options: {
        address: string;
        token: PhotonToken;
        tls: boolean;
    }): PhotonClient;
}
/** The SDK's entry point, from the install beside the config or from the module path. */
export declare function loadPhotonSdk(installDir: string): Promise<PhotonSdk>;
export declare function attachmentLabel(attachment: PhotonAttachment): string | null;
export interface ImessageSourceOptions {
    sdk: PhotonSdk;
    /** The lines to listen on, or a function that finds them again after a dropped stream. */
    lines: PhotonLineConfig[] | (() => Promise<PhotonLineConfig[]>);
    includeDirect: boolean;
    log: (message: string) => void;
    /** First wait before reconnecting after a dropped stream; it doubles up to one minute. */
    retryMs?: number;
}
export declare class ImessageSource implements ChatSource {
    private readonly options;
    readonly id = "imessage";
    private clients;
    private readonly chats;
    private stopped;
    private readonly abort;
    private readonly recent;
    constructor(options: ImessageSourceOptions);
    /** Listens until `stop()`. A dropped stream is reconnected; a fatal credential or line error is thrown. */
    start(onEvent: (event: ChatEvent) => void): Promise<void>;
    stop(): Promise<void>;
    private runOnce;
    private consume;
    /** Two lines of one project can deliver the same event; only its first delivery is kept. */
    private remember;
    private toChatEvent;
    private chatOf;
    private closeClients;
}
