/**
 * OpenAI-compatible speech: POST <base>/audio/speech with { model, input, response_format, voice? }, the reply is the
 * audio itself. The request shape follows the openai-speech adapter of oh-my-pi (packages/ai/src/speech/openai-speech.ts,
 * MIT licence); compatible endpoints accept the same body.
 */
import { postForAudio } from '../http.js';
import { OPENAI_SPEECH_BASE_URL } from '../config.js';
/** The speech API requires a voice; the default endpoint gets this one when the call names none. */
const DEFAULT_VOICE = 'alloy';
/** The default endpoint refuses an input longer than this many characters. */
export const OPENAI_SPEECH_MAX_CHARS = 4096;
export function synthesizeOpenAi(config, request) {
    const voice = request.voice ?? (config.baseUrl === OPENAI_SPEECH_BASE_URL ? DEFAULT_VOICE : undefined);
    const body = {
        model: config.model,
        input: request.text,
        response_format: request.codec,
        ...(voice !== undefined ? { voice } : {}),
    };
    return postForAudio(`${config.baseUrl}/audio/speech`, { accept: 'audio/*', authorization: `Bearer ${config.apiKey}` }, body, 'OpenAI-compatible speech request', config.apiKey);
}
