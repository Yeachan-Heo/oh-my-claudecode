/**
 * Speech input of one call. Deepgram Flux decides the turns; Nova-3 gives their words. Both get the same audio, joined
 * into 80 ms frames. Times are on one clock: seconds of audio sent to the sockets, counted in whole frames from the start
 * of the call. Nova-3 reports each result's span on that clock. Flux reports the audio window a turn event ends at.
 *
 * A word belongs to the turn its middle falls in. A likely end or a turn end is reported at once when final results cover
 * its time. Otherwise a Finalize is sent and the event waits for final results that cover it, for at most
 * `finalizeWaitMs`. At that limit the words are read when any Nova-3 result reaches the event time; when none does, the
 * event takes Flux's text. Nothing is reported after close(). A Flux failure reports the waiting turn events first; a
 * Nova-3 failure leaves the turns to Flux's text.
 */
import { type OpenWords } from './nova-words.js';
import type { OpenEars } from './stream-ports.js';
export interface FluxOptions {
    /** Address without the path. Tests point this at a local server. */
    baseUrl?: string;
    /** Time without any message from Flux, while audio is sent, after which the ears fail. Tests pass a shorter value. */
    idleTimeoutMs?: number;
    /** Longest wait for final results that cover a likely end or a turn end. Tests pass a shorter value. */
    finalizeWaitMs?: number;
    /** Source of Nova-3 words. Defaults to Nova-3 on `baseUrl`; tests and live checks may pass another. */
    openWords?: OpenWords;
    /** Every parsed message from Flux, for live checks. */
    onMessage?: (message: Record<string, unknown>) => void;
}
/** Speech input for `apiKey`. The language is `pl-PL`; only its primary part goes to Flux as `language_hint`. */
export declare function fluxEars(apiKey: string, options?: FluxOptions): OpenEars;
