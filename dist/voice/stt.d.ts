/**
 * Speech-to-text for one recorded utterance.
 *
 * OMC_VOICE_STT_CMD is an argv template (no shell) with `{audio_path}`; the
 * recognizer prints the text on stdout. OMC_VOICE_STT_URL is an endpoint
 * compatible with OpenAI's /v1/audio/transcriptions; OMC_VOICE_STT_KEY is sent
 * as a bearer token and never printed or put in arguments. The language sent to
 * the endpoint is the option, else OMC_VOICE_LANG, else en.
 */
export interface TranscribeOptions {
    env?: NodeJS.ProcessEnv;
    lang?: string;
    timeoutMs?: number;
}
export interface Transcript {
    /** Empty when nothing was said or the recognizer produced a silence phrase. */
    text: string;
    /** Set when the transcript file was over the output limit: `text` holds only its first part. */
    truncated?: true;
}
export declare const TRANSCRIBE_TIMEOUT_MS = 60000;
export declare function normalizePhrase(text: string): string;
export declare function transcribe(audioPath: string, options?: TranscribeOptions): Promise<Transcript>;
export interface QueueOptions extends TranscribeOptions {
    /** Files over this many bytes are refused before any recognizer runs. */
    maxBytes?: number;
    /** Epoch milliseconds: no recognizer starts after it, and a running one is stopped at it. */
    deadlineAt?: number;
    /** The clock of the deadline, in epoch milliseconds. Tests inject one; the default is Date.now. */
    now?: () => number;
}
/**
 * Transcribe one file with the first recognizer that produces text: the configured one (OMC_VOICE_STT_CMD or
 * OMC_VOICE_STT_URL) first, then the local recognizers found on the PATH. A recognizer that fails or prints no text
 * hands the file to the next one; the deadline ends the queue. Returns empty text only when every recognizer returned
 * empty; otherwise throws with every failure.
 */
export declare function transcribeQueued(audioPath: string, options?: QueueOptions): Promise<Transcript>;
