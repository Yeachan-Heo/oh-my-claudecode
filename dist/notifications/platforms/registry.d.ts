/**
 * Chat platform adapters. A platform is an adapter with an id: it sends notifications, and optionally receives
 * messages. The built-in adapters and any registered ones are looked up by id; a platform is active when its
 * switch OMC_<ID>=1 is set (the id upper-cased, with dashes as underscores).
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
/** What became of one inbound message: accepted when a route or a reply took it, with the session it went to when known. */
export interface InboundDisposition {
    accepted: boolean;
    sessionId?: string;
    /** The pane the message was routed to, when a route accepted it. */
    paneId?: string;
}
/**
 * Receives one inbound message and returns what became of it: an InboundDisposition, or a promise of one. The caller
 * applies the sender gate, deduplication and routing. An adapter that does not need the result ignores it. The return
 * type is unknown so that any handler still fits; an adapter checks the value it gets back before it relies on it.
 */
export type InboundHandler = (message: InboundMessage) => unknown;
/** Final outcome of a durable inbound message. A message whose reply failed is retried by the queue and gets none. */
export type PromptOutcome = "delivered" | "dropped";
export interface PlatformAdapter {
    /** Platform id: the value of the route `platform` field and of the notification platform name. */
    readonly id: string;
    /**
     * Set on adapters that receive HTTP webhooks: each inbound message is written to the durable queue before the webhook
     * is answered, and the poll loop hands it to the reply path later.
     */
    readonly durableInbound?: true;
    /** Durable inbound only: awaited before the message is handled; false drops it. */
    readonly beforePrompt?: (message: InboundMessage) => Promise<boolean>;
    /** Durable inbound only: awaited once the message is delivered or dropped for good. */
    readonly onPromptSettled?: (message: InboundMessage, outcome: PromptOutcome) => Promise<void>;
    /** Deliver one notification. Errors are reported in the result, never thrown. */
    send(payload: NotificationPayload): Promise<NotificationResult>;
    /** Receive messages until `signal` aborts. Only adapters that take input implement it. */
    startInbound?(onMessage: InboundHandler, signal: AbortSignal, log: (message: string) => void): Promise<void>;
    /** False when a pairing code must not be issued for this adapter, because its sender is not a single person. */
    readonly allowsPairing?: boolean;
}
/** Add an adapter under its id. A second adapter with the same id replaces the first. */
export declare function registerPlatform(adapter: PlatformAdapter): void;
export declare function platformAdapter(id: string): PlatformAdapter | undefined;
export declare function platformAdapters(): PlatformAdapter[];
/** The environment switch of a platform: OMC_<ID>, with dashes read as underscores. */
export declare function platformSwitchName(id: string): string;
/** Each chat adapter's OMC_<ID> switch and its OMC_<ID>_* settings: what a session-end notification needs to reach the adapter. */
export declare function chatAdapterEnvironment(): NodeJS.ProcessEnv;
/** Only the OMC_<ID> switches. They decide which chat adapters are configured, so the callback action reads the same decision as the notification action without the adapters' settings. */
export declare function chatAdapterSwitches(): NodeJS.ProcessEnv;
/** An adapter is active when its switch is set to 1. */
export declare function isAdapterActivated(id: string, env?: NodeJS.ProcessEnv): boolean;
