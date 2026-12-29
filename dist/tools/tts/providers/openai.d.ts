/**
 * OpenAI-compatible speech: POST <base>/audio/speech with { model, input, response_format, voice? }, the reply is the
 * audio itself. The request shape follows the openai-speech adapter of oh-my-pi (packages/ai/src/speech/openai-speech.ts,
 * MIT licence); compatible endpoints accept the same body.
 */
import type { SpeechCodec } from '../output.js';
import { type OpenAiSpeechConfig } from '../config.js';
/** The default endpoint refuses an input longer than this many characters. */
export declare const OPENAI_SPEECH_MAX_CHARS = 4096;
export interface OpenAiSpeechRequest {
    text: string;
    codec: SpeechCodec;
    voice?: string;
}
export declare function synthesizeOpenAi(config: OpenAiSpeechConfig, request: OpenAiSpeechRequest): Promise<Buffer>;
