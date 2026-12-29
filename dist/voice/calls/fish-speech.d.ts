/**
 * Speech output over Fish Audio's live TTS socket. One socket serves one utterance. The next socket is opened as soon as
 * one is taken, so an utterance does not wait for the connection; text written before the socket is ready is queued.
 */
import type { Mouth, MouthOptions, OpenFishSocket, OpenMouth } from './stream-ports.js';
export declare const openMouth: OpenMouth;
/** `openMouth` with another silence limit after the text ends. Tests use a short one. */
export declare function openMouthWithSilenceLimit(open: OpenFishSocket, options: MouthOptions, silenceMs: number): Promise<Mouth>;
