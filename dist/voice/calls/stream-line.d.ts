/**
 * The Twilio media stream of one call as a PhoneLine: 16-bit PCM in, mu-law media messages out. Each utterance ends with a
 * mark; Twilio sends the mark back once the audio before it has played. A mark that does not come back in time counts as
 * played. A clear drops the pending marks, so the marks Twilio returns afterwards do nothing. Twilio plays the audio in
 * order, so each piece starts when the audio sent before it ends; the mark timers and the heard time follow that timeline.
 */
import type { PhoneLine } from './stream-ports.js';
import type { WsConnection } from './ws.js';
export interface StreamLineOptions {
    /** Time allowed for a mark after the remaining audio has played. Tests pass a short value. */
    markGraceMs?: number;
}
/** A PhoneLine that also takes the mark messages read from the Twilio socket. */
export interface StreamLine extends PhoneLine {
    /** Called by the call session for each Twilio `mark` message. A name that is not pending is ignored. */
    markReceived(name: string): void;
}
/** Opens the line for one stream. The socket stays owned by the caller, which reads it and passes the marks in. */
export declare function openStreamLine(twilio: WsConnection, streamSid: string, options?: StreamLineOptions): StreamLine;
