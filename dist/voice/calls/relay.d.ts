/**
 * Fast voice calls over Twilio ConversationRelay. Twilio turns the callee's speech into `prompt` messages and speaks the
 * `text` messages this module sends. One agent session (fast-agent.ts) lives for the whole call: each callee turn is one
 * agent turn, and its text goes out as the agent produces it. This module knows the Twilio messages only and changes the
 * call through the LiveCallWriter; the manager writes the record. A connection is admitted once per call, while the call
 * is answered, and only with the Twilio signature of its wss address. The path carries an unguessable per-call secret.
 * Reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { CallRecord, LiveCall, LiveCallWriter } from './core.js';
import type { StartFastAgent } from './fast-agent.js';
export interface RelayDeps {
    manager: LiveCallWriter;
    authToken: string;
    publicBaseUrl: string;
    model: string;
    /** Starts the agent for a call. Not called for policy none. */
    startAgent: StartFastAgent;
    /** Length of one silent period. Defaults to 10 s. */
    silenceMs?: number;
    /** How long a failed call waits for the action callback before it is failed and hung up. Defaults to 15 s. */
    handoverMs?: number;
    /** Grace time after Twilio's off event before a farewell ends the call. Defaults to 400 ms. */
    hangupGraceMs?: number;
    /** Time after the estimated end of a farewell that Twilio never reported as over. Defaults to 3 s. */
    hangupMarginMs?: number;
}
export interface Relay {
    /** Starts the agent of a call, if the policy allows one, before the number is dialled. */
    open(record: CallRecord): Promise<LiveCall>;
    /** Upgrade handler for the relay path. A path with no open call, a bad signature or a second connection is refused. */
    upgrade: (pathname: string, request: IncomingMessage, socket: Duplex, head: Buffer) => void;
}
export declare function createRelay(deps: RelayDeps): Relay;
