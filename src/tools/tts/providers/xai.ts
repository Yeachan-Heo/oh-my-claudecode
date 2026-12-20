/**
 * xAI speech: POST <base>/tts with the text, the voice and the language. output_format is sent only for WAV or for a
 * sample rate or MP3 bit rate that is not the default. The request shape follows the xai-tts adapter of oh-my-pi
 * (packages/ai/src/speech/xai-tts.ts, MIT licence).
 */

import { postForAudio } from '../http.js';
import type { SpeechCodec } from '../output.js';

export const XAI_SPEECH_BASE_URL = 'https://api.x.ai/v1';

const DEFAULT_VOICE = 'eve';
const DEFAULT_LANGUAGE = 'auto';
const DEFAULT_SAMPLE_RATE = 24000;
const DEFAULT_BIT_RATE = 128000;

export interface XaiSpeechRequest {
  text: string;
  codec: SpeechCodec;
  voice?: string;
  language?: string;
  sampleRate?: number;
  bitRate?: number;
}

/** The key from XAI_API_KEY. A missing key throws an error that names the variable. */
export function xaiApiKey(): string {
  const key = process.env.XAI_API_KEY?.trim();
  if (!key) throw new Error('No API key for xAI speech: set XAI_API_KEY');
  return key;
}

/** The JSON body of a speech request. */
export function xaiBody(request: XaiSpeechRequest): Record<string, unknown> {
  const sampleRate = request.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const bitRate = request.bitRate ?? DEFAULT_BIT_RATE;
  const outputOverridden =
    request.codec !== 'mp3' || sampleRate !== DEFAULT_SAMPLE_RATE || bitRate !== DEFAULT_BIT_RATE;
  return {
    text: request.text,
    voice_id: request.voice ?? DEFAULT_VOICE,
    language: request.language ?? DEFAULT_LANGUAGE,
    ...(outputOverridden
      ? {
          output_format: {
            codec: request.codec,
            sample_rate: sampleRate,
            ...(request.codec === 'mp3' ? { bit_rate: bitRate } : {}),
          },
        }
      : {}),
  };
}

export function synthesizeXai(apiKey: string, request: XaiSpeechRequest): Promise<Buffer> {
  return postForAudio(
    `${XAI_SPEECH_BASE_URL}/tts`,
    { accept: 'audio/*', authorization: `Bearer ${apiKey}` },
    xaiBody(request),
    'xAI speech request',
    apiKey,
  );
}
