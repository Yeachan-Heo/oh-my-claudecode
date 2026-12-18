/**
 * Letta Cloud speech: POST <LETTA_BASE_URL>/v1/audio/speech with the ElevenLabs request fields (text, voice_id, model_id,
 * output_format, language_code). With with_timestamps the route is /v1/audio/speech/with-timestamps and the reply is JSON
 * holding the audio in base64 and the word timings. Letta forwards the request with its own key and charges the
 * organization's credits. The request shape and the error handling follow the speech-generation skill of letta-code
 * (src/skills/builtin/shared/speech-generation/SKILL.md, MIT, copyright ElevenLabs; the notice is in docs/CREDITS.md).
 */

import { lettaUrl, type LettaSettings } from '../../../../scripts/lib/letta-client.mjs';
import { maskSecrets, readReplyBytes, TTS_TIMEOUT_MS } from '../http.js';
import type { SpeechCodec } from '../output.js';

/** The model of a request when neither the persona nor the call names one. */
export const LETTA_SPEECH_MODEL = 'eleven_v4';

const ERROR_EXCERPT_CHARS = 300;
const OUTPUT_FORMAT: Record<SpeechCodec, string> = { mp3: 'mp3_44100_128', wav: 'wav_44100' };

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

/**
 * One POST to the speech route, bounded by TTS_TIMEOUT_MS. A 500 reply is retried once; a 402 reply names the credits and
 * is not retried; any other non-2xx reply is reported with its status and a masked, cut excerpt.
 */
async function post(settings: LettaSettings, path: string, body: unknown): Promise<Buffer> {
  for (let attempt = 1; ; attempt += 1) {
    const signal = AbortSignal.timeout(TTS_TIMEOUT_MS);
    try {
      const response = await fetch(lettaUrl(settings, path), {
        method: 'POST',
        headers: {
          accept: 'application/json, audio/*',
          authorization: `Bearer ${settings.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
      const bytes = await readReplyBytes(response);
      if (response.ok) {
        if (bytes.length === 0) throw new Error('Letta speech returned no audio.');
        return bytes;
      }
      if (response.status === 500 && attempt === 1) continue;
      if (response.status === 402) {
        throw new Error('Letta credits are not enough for this speech request (402): top up the organization credits.');
      }
      const excerpt = maskSecrets(bytes.toString('utf8'), settings.apiKey).slice(0, ERROR_EXCERPT_CHARS);
      throw new Error(`Letta speech request failed (${response.status}): ${excerpt}`);
    } catch (error) {
      if (signal.aborted) throw new Error(`Letta speech request did not finish within ${TTS_TIMEOUT_MS / 1000} seconds.`);
      throw error;
    }
  }
}

/** The audio of one request, and the word timings when the request asked for them. */
export async function synthesizeLetta(settings: LettaSettings, request: LettaSpeechRequest): Promise<LettaSpeechReply> {
  const body = {
    text: request.text,
    voice_id: request.voice,
    model_id: request.model,
    output_format: OUTPUT_FORMAT[request.codec],
    ...(request.language !== undefined ? { language_code: request.language } : {}),
  };
  if (!request.withTimestamps) return { audio: await post(settings, '/v1/audio/speech', body) };

  const reply = JSON.parse((await post(settings, '/v1/audio/speech/with-timestamps', body)).toString('utf8')) as {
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
