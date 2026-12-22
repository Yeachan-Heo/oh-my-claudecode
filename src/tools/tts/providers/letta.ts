/**
 * Letta Cloud speech: POST <LETTA_BASE_URL>/v1/audio/speech with the ElevenLabs request fields (text, voice_id, model_id,
 * output_format, language_code). With with_timestamps the route is /v1/audio/speech/with-timestamps and the reply is JSON
 * holding the audio in base64 and the word timings. The request shape follows the speech-generation skill of letta-code
 * (src/skills/builtin/shared/speech-generation/SKILL.md, MIT, copyright ElevenLabs; the notice is in docs/CREDITS.md).
 */

import type { LettaSettings } from '../../../../scripts/lib/letta-client.mjs';
import { lettaPost } from '../../letta-http.js';
import { TTS_TIMEOUT_MS } from '../http.js';
import type { SpeechCodec } from '../output.js';

/** The model of a request when neither the persona nor the call names one. */
export const LETTA_SPEECH_MODEL = 'eleven_v4';

const OUTPUT_FORMAT: Record<SpeechCodec, string> = { mp3: 'mp3_44100_128', wav: 'wav_44100' };

/**
 * The longest text sent as wav. A wav_44100 reply is about 88 kB per second and the reply limit is 32 MiB (about 6 minutes of
 * audio), so a longer text is refused before the paid request. The length of the audio is not known until it arrives, so this
 * is a limit on characters, set with margin.
 */
export const LETTA_WAV_MAX_CHARS = 3000;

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
export async function synthesizeLetta(settings: LettaSettings, request: LettaSpeechRequest): Promise<LettaSpeechReply> {
  if (request.codec === 'wav' && request.text.length > LETTA_WAV_MAX_CHARS) {
    throw new Error(`The text is too long for wav (more than ${LETTA_WAV_MAX_CHARS} characters): use mp3, or a shorter text.`);
  }
  const body = {
    text: request.text,
    voice_id: request.voice,
    model_id: request.model,
    output_format: OUTPUT_FORMAT[request.codec],
    ...(request.language !== undefined ? { language_code: request.language } : {}),
  };
  if (!request.withTimestamps) {
    return { audio: await lettaPost(settings, '/v1/audio/speech', body, TTS_TIMEOUT_MS, 'Letta speech request') };
  }

  const bytes = await lettaPost(
    settings,
    '/v1/audio/speech/with-timestamps',
    body,
    TTS_TIMEOUT_MS,
    'Letta speech request',
  );
  const reply = JSON.parse(bytes.toString('utf8')) as {
    audio_base64?: unknown;
    alignment?: unknown;
    normalized_alignment?: unknown;
    words?: unknown;
  };
  if (typeof reply.audio_base64 !== 'string' || reply.audio_base64 === '') {
    throw new Error('Letta word-timing reply has no audio.');
  }
  return {
    audio: Buffer.from(reply.audio_base64, 'base64'),
    timing: {
      alignment: reply.alignment ?? null,
      normalized_alignment: reply.normalized_alignment ?? null,
      words: Array.isArray(reply.words) ? reply.words : [],
    },
  };
}
