/**
 * The candidate chain of tts: OMC_TTS_CHAIN names the cloud speech providers in the order they are tried (default
 * openai, xai). A cloud candidate that is not configured, is refused by disableExternalLLM, or fails is recorded and
 * the next one is tried. There is no local candidate.
 */

import { extname } from 'node:path';
import { lettaSettings } from '../../../scripts/lib/letta-client.mjs';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { OPENAI_SPEECH_BASE_URL, openAiSpeechConfig } from './config.js';
import type { Persona, PersonaBinding } from './persona.js';
import { maskSecrets } from './http.js';
import { writeAudio, writeSidecar, type SpeechCodec } from './output.js';
import { LETTA_SPEECH_MODEL, LETTA_WAV_MAX_CHARS, synthesizeLetta, type LettaWordTiming } from './providers/letta.js';
import { OPENAI_SPEECH_MAX_CHARS, synthesizeOpenAi } from './providers/openai.js';
import { synthesizeXai, xaiApiKey, type XaiSpeechRequest } from './providers/xai.js';

export const TTS_PROVIDERS = ['openai', 'xai', 'letta'] as const;
export type TtsProviderName = (typeof TTS_PROVIDERS)[number];
export const DEFAULT_TTS_CHAIN: readonly TtsProviderName[] = ['openai', 'xai'];

/** The chain from OMC_TTS_CHAIN, or the default when it is unset. A name that is not a provider is an error. */
export function ttsChain(raw: string | undefined = process.env.OMC_TTS_CHAIN): TtsProviderName[] {
  if (raw === undefined || raw.trim() === '') return [...DEFAULT_TTS_CHAIN];
  const chain: TtsProviderName[] = [];
  for (const part of raw.split(',')) {
    const name = part.trim().toLowerCase();
    if (name === '') continue;
    if (!(TTS_PROVIDERS as readonly string[]).includes(name)) {
      throw new Error(`OMC_TTS_CHAIN "${name}" is not supported: use one or more of ${TTS_PROVIDERS.join(', ')}`);
    }
    if (!chain.includes(name as TtsProviderName)) chain.push(name as TtsProviderName);
  }
  if (chain.length === 0) throw new Error(`OMC_TTS_CHAIN names no provider: use one or more of ${TTS_PROVIDERS.join(', ')}`);
  return chain;
}

/** The order in which the candidates are tried. A preferred provider (the persona's) that is in the chain moves to the front. */
export function candidateOrder(chain: readonly TtsProviderName[], preferred?: TtsProviderName): TtsProviderName[] {
  if (preferred === undefined || !chain.includes(preferred)) return [...chain];
  return [preferred, ...chain.filter((name) => name !== preferred)];
}

export interface SpeechJob {
  text: string;
  codec: SpeechCodec;
  /** The file the caller asked for, already checked by outputFile. */
  file: string;
  voice?: string;
  language?: string;
  sampleRate?: number;
  bitRate?: number;
  /** The persona of the call: its voice and model per provider, and its preferred provider. */
  persona?: Persona;
  /** Letta only: also write the word timings to a .json file beside the audio. */
  withTimestamps?: boolean;
}

export interface SpeechOutcome {
  /** The file that was written. */
  file: string;
  bytes: number;
  provider: TtsProviderName;
  codec: SpeechCodec;
  /** One entry per candidate that was tried, in order. */
  attempts: string[];
  /** The word-timing file, when the request asked for timings and the provider returned them. */
  timingFile?: string;
  /** Why the word-timing file was not written, when the audio was saved but the file could not be. */
  timingError?: string;
}

/** A candidate that is not used for this request: it is not configured or cannot honour the request. */
class Skip extends Error {}

interface SpeechReply {
  audio: Buffer;
  timing?: LettaWordTiming;
}

interface CloudCall {
  detail: string;
  /** The key to mask in the error text of this call. */
  secret: string;
  send(): Promise<SpeechReply>;
}

/** Checks a cloud candidate's settings and the request before any network call. A setting problem is a Skip. */
function cloudCall(provider: TtsProviderName, job: SpeechJob, binding: PersonaBinding): CloudCall {
  try {
    const voice = job.voice ?? binding.voice;
    if (job.withTimestamps && provider !== 'letta') throw new Skip('it does not take with_timestamps');
    if (provider === 'letta') {
      if (job.sampleRate !== undefined || job.bitRate !== undefined) {
        throw new Skip('it does not take sample_rate or bit_rate');
      }
      if (voice === undefined) throw new Skip('it needs voice_id');
      if (job.codec === 'wav' && job.text.length > LETTA_WAV_MAX_CHARS) {
        throw new Skip(`it takes at most ${LETTA_WAV_MAX_CHARS} characters as wav`);
      }
      const settings = lettaSettings();
      const model = binding.model ?? LETTA_SPEECH_MODEL;
      const request = {
        text: job.text,
        codec: job.codec,
        voice,
        model,
        language: job.language,
        withTimestamps: job.withTimestamps === true,
      };
      return {
        detail: `model=${model}`,
        secret: settings.apiKey,
        send: () => synthesizeLetta(settings, request),
      };
    }
    if (provider === 'openai') {
      if (job.sampleRate !== undefined || job.bitRate !== undefined) {
        throw new Skip('it does not take sample_rate or bit_rate');
      }
      const config = openAiSpeechConfig(binding.model);
      if (config.baseUrl === OPENAI_SPEECH_BASE_URL && job.text.length > OPENAI_SPEECH_MAX_CHARS) {
        throw new Skip(`the default endpoint takes at most ${OPENAI_SPEECH_MAX_CHARS} characters`);
      }
      return {
        detail: `model=${config.model}`,
        secret: config.apiKey,
        send: async () => ({ audio: await synthesizeOpenAi(config, { text: job.text, codec: job.codec, voice }) }),
      };
    }
    const apiKey = xaiApiKey();
    const request: XaiSpeechRequest = {
      text: job.text,
      codec: job.codec,
      voice,
      language: job.language,
      sampleRate: job.sampleRate,
      bitRate: job.bitRate,
    };
    return {
      detail: `voice=${voice ?? 'eve'}`,
      secret: apiKey,
      send: async () => ({ audio: await synthesizeXai(apiKey, request) }),
    };
  } catch (error) {
    if (error instanceof Skip) throw error;
    throw new Skip(error instanceof Error ? error.message : String(error));
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The word-timing file beside an audio file: a.mp3 becomes a.json. */
export function timingSiblingOf(file: string): string {
  const ext = extname(file);
  return ext === '' ? `${file}.json` : `${file.slice(0, -ext.length)}.json`;
}

/** Runs the chain for one request. Resolves with the file that was written, or throws with every attempt. */
export async function runSpeechChain(job: SpeechJob, chain: readonly TtsProviderName[]): Promise<SpeechOutcome> {
  const attempts: string[] = [];
  const bindings = job.persona?.bindings ?? {};
  for (const provider of candidateOrder(chain, job.persona?.provider)) {
    if (isExternalLLMDisabled()) {
      attempts.push(`${provider}: skipped (disableExternalLLM is set)`);
      continue;
    }
    let call: CloudCall;
    try {
      call = cloudCall(provider, job, bindings[provider] ?? {});
    } catch (error) {
      if (error instanceof Skip) {
        attempts.push(`${provider}: skipped (${error.message})`);
        continue;
      }
      throw error;
    }
    let reply: SpeechReply;
    try {
      reply = await call.send();
    } catch (error) {
      attempts.push(`${provider}: failed: ${maskSecrets(messageOf(error), call.secret)}`);
      continue;
    }
    // A local write error is not a provider failure: it stops the chain, so the same text is not synthesized again.
    const size = writeAudio(job.file, reply.audio);
    attempts.push(`${provider}: saved (${call.detail})`);
    const outcome: SpeechOutcome = { file: job.file, bytes: size, provider, codec: job.codec, attempts };
    if (reply.timing) {
      // The audio is paid for and on disk, so a timing file that cannot be written is reported beside it
      // and the chain stops here.
      const timingFile = timingSiblingOf(job.file);
      try {
        writeSidecar(timingFile, `${JSON.stringify(reply.timing, null, 2)}\n`);
        outcome.timingFile = timingFile;
      } catch (error) {
        outcome.timingError = messageOf(error);
      }
    }
    return outcome;
  }
  throw new Error(`No speech provider produced the audio: ${attempts.join('; ')}`);
}
