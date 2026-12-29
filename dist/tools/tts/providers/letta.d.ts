/**
 * Letta Cloud speech: POST <LETTA_BASE_URL>/v1/audio/speech with the ElevenLabs request fields (text, voice_id, model_id,
 * output_format, language_code). With with_timestamps the route is /v1/audio/speech/with-timestamps and the reply is JSON
 * holding the audio in base64 and the word timings. The request shape follows the speech-generation skill of letta-code
 * (src/skills/builtin/shared/speech-generation/SKILL.md, MIT, copyright ElevenLabs; the notice is in docs/CREDITS.md).
 */
import type { LettaSettings } from '../../../../scripts/lib/letta-client.mjs';
import type { SpeechCodec } from '../output.js';
/** The model of a request when neither the persona nor the call names one. */
export declare const LETTA_SPEECH_MODEL = "eleven_v4";
/**
 * The longest text the Letta route takes as wav. A wav_44100 reply is about 88 kB per second and the reply limit is 32 MiB
 * (about 6 minutes of audio), so the tts chain skips the Letta candidate for a longer text, before the paid request. The
 * audio length is not known until it arrives, so this is a limit on characters, set with margin.
 */
export declare const LETTA_WAV_MAX_CHARS = 3000;
export interface LettaSpeechRequest {
    text: string;
    codec: SpeechCodec;
    voice: string;
    model: string;
    language?: string;
    withTimestamps: boolean;
}
export interface LettaWordTiming {
    alignment: unknown;
    normalized_alignment: unknown;
    words: unknown[];
}
export interface LettaSpeechReply {
    audio: Buffer;
    timing?: LettaWordTiming;
}
/** The audio of one request, and the word timings when the request asked for them. */
export declare function synthesizeLetta(settings: LettaSettings, request: LettaSpeechRequest): Promise<LettaSpeechReply>;
