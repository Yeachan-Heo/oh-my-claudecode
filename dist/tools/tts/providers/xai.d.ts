/**
 * xAI speech: POST <base>/tts with the text, the voice and the language. output_format is sent only for WAV or for a
 * sample rate or MP3 bit rate that is not the default. The request shape follows the xai-tts adapter of oh-my-pi
 * (packages/ai/src/speech/xai-tts.ts, MIT licence).
 */
import type { SpeechCodec } from '../output.js';
export declare const XAI_SPEECH_BASE_URL = "https://api.x.ai/v1";
export interface XaiSpeechRequest {
    text: string;
    codec: SpeechCodec;
    voice?: string;
    language?: string;
    sampleRate?: number;
    bitRate?: number;
}
/** The key from XAI_API_KEY. A missing key throws an error that names the variable. */
export declare function xaiApiKey(): string;
/** The JSON body of a speech request. */
export declare function xaiBody(request: XaiSpeechRequest): Record<string, unknown>;
export declare function synthesizeXai(apiKey: string, request: XaiSpeechRequest): Promise<Buffer>;
