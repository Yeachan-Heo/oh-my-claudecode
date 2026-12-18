/**
 * OpenAI-compatible speech: POST <base>/audio/speech with { model, input, response_format, voice? }, the reply is the
 * audio itself. The request shape follows the openai-speech adapter of oh-my-pi (packages/ai/src/speech/openai-speech.ts,
 * MIT licence); compatible endpoints accept the same body.
 */

import { postForAudio } from '../http.js';
import type { SpeechCodec } from '../output.js';
import type { OpenAiSpeechConfig } from '../config.js';

export interface OpenAiSpeechRequest {
  text: string;
  codec: SpeechCodec;
  voice?: string;
}

export function synthesizeOpenAi(config: OpenAiSpeechConfig, request: OpenAiSpeechRequest): Promise<Buffer> {
  const body = {
    model: config.model,
    input: request.text,
    response_format: request.codec,
    ...(request.voice !== undefined ? { voice: request.voice } : {}),
  };
  return postForAudio(
    `${config.baseUrl}/audio/speech`,
    { accept: 'audio/*', authorization: `Bearer ${config.apiKey}` },
    body,
    'OpenAI-compatible speech request',
    config.apiKey,
  );
}
