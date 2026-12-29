import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { CallManager, CallRecord } from './core.js';
import { type WsConnection } from './ws.js';
export interface RealtimeSettings {
    apiKey: string;
    model: string;
    /** Responses model of the delegated backend that runs the agent_consult calls. */
    consultModel: string;
    /** Session address. Defaults to the GPT-Live endpoint. */
    url?: string;
    /** Opens the session connection. The tests replace it with a local stand-in. */
    connect?: (url: string, headers: Record<string, string>) => Promise<WsConnection>;
}
export interface RealtimeDeps {
    manager: CallManager;
    settings: RealtimeSettings;
}
/** The session start event for one call. The consult tool is offered only when the call policy allows the agent to answer. */
export declare function sessionStartEvent(call: CallRecord, settings: RealtimeSettings): Record<string, unknown>;
/** Upgrade handler for the media path. A path with no realtime call that is still open gets its socket destroyed. */
export declare function mediaUpgradeHandler(deps: RealtimeDeps): (pathname: string, request: IncomingMessage, socket: Duplex, head: Buffer) => void;
