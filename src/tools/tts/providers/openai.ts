/**
 * OpenAI-compatible speech: POST <base>/audio/speech with { model, input, response_format, voice? }, the reply is the
 * audio itself. The request shape follows the OpenAI speech API; compatible endpoints accept the same body.
 */

import { postForAudio } from '../http.js';
import type { SpeechCodec } from '../output.js';
import type { OpenAiSpeechConfig } from '../config.js';

export interface OpenAiSpeechRequest {
  text: string;
  codec: SpeechCodec;
  voice?: string;
}

export function synthesizeOpenAi(
  config: OpenAiSpeechConfig,
  request: OpenAiSpeechRequest,
  signal: AbortSignal,
): Promise<Buffer> {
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
    signal,
    'OpenAI-compatible speech request',
    config.apiKey,
  );
}
