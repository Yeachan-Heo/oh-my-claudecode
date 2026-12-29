/**
 * Voice calls over a Twilio media stream with live speech both ways: the call session of the stream mode. The ears (speech
 * in), the mouth (speech out) and the agent are passed in; this module joins them into one call. Twilio's media messages carry
 * the callee's audio in and the speech out, and the marks say when speech has been heard. Speech sounds in queue order, and
 * only the head of the queue is on the line, so at most one utterance is open there. The ears give the whole callee line since
 * its start: the line in progress is replaced by its next text, and only the words of lines that ended without a reply are
 * owed. The session changes the call only through the LiveCallWriter; the manager writes the record. A connection is admitted
 * once per call, while the call is open, with the unguessable secret of the path, and its start message must carry the call sid
 * of the record.
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { CallRecord, LiveCall, LiveCallWriter } from './core.js';
import type { StartFastAgent } from './fast-agent.js';
import type { Mouth, OpenEars } from './stream-ports.js';
export interface StreamDeps {
    manager: LiveCallWriter;
    model: string;
    language: string;
    startAgent: StartFastAgent;
    openMouth: () => Promise<Mouth>;
    openEars: OpenEars;
    /** Length of one silent period. Defaults to 10 s; three in a row end the call. */
    silenceMs?: number;
    /** How long a failed call waits for Twilio's action before it is failed and hung up. Defaults to 15 s. */
    handoverMs?: number;
    /** Time from the start of the stream to the end of the call. Defaults to 10 min. */
    maxCallMs?: number;
}
export interface StreamCalls {
    /** Starts the agent and the mouth of a call and sets up the greeting, which sounds once the stream starts. Refuses policy none. */
    open(record: CallRecord): Promise<LiveCall>;
    /** Upgrade handler for the stream path. A wrong secret or a second connection is refused. */
    upgrade: (pathname: string, request: IncomingMessage, socket: Duplex, head: Buffer) => void;
}
/** Admits the upgrade of a stream path with a known secret. A wrong secret is refused; a second connection is refused. */
export declare function createStreamCalls(deps: StreamDeps): StreamCalls;
