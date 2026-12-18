/**
 * The candidate chain of tts: OMC_TTS_CHAIN names the speech providers in the order they are tried (default
 * openai, xai, local). For MP3 the cloud candidates go before the local one; for WAV the chain order is kept.
 * A cloud candidate that is not configured, is refused by disableExternalLLM, or fails is recorded and the next one
 * is tried. The local engine ends the chain: its failure is the failure of the call.
 */

import { basename, extname } from 'node:path';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { openAiSpeechConfig } from './config.js';
import { maskSecrets } from './http.js';
import { outputFile, writeAudio, type SpeechCodec } from './output.js';
import { synthesizeLocal } from './providers/local.js';
import { synthesizeOpenAi } from './providers/openai.js';
import { synthesizeXai, xaiApiKey, type XaiSpeechRequest } from './providers/xai.js';

export const TTS_PROVIDERS = ['openai', 'xai', 'local'] as const;
export type TtsProviderName = (typeof TTS_PROVIDERS)[number];
export const DEFAULT_TTS_CHAIN: readonly TtsProviderName[] = ['openai', 'xai', 'local'];

const CLOUD_PROVIDERS: readonly TtsProviderName[] = ['openai', 'xai'];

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

/** The order in which the candidates are tried for `codec`: MP3 puts the cloud candidates before the local one. */
export function candidateOrder(chain: readonly TtsProviderName[], codec: SpeechCodec): TtsProviderName[] {
  if (codec === 'wav') return [...chain];
  return [...chain.filter((name) => CLOUD_PROVIDERS.includes(name)), ...chain.filter((name) => !CLOUD_PROVIDERS.includes(name))];
}

export interface SpeechJob {
  text: string;
  codec: SpeechCodec;
  /** The output path as the caller gave it; a local WAV for an MP3 request is named after it. */
  outputPath: string;
  /** The file the caller asked for, already checked by outputFile. */
  file: string;
  voice?: string;
  language?: string;
  sampleRate?: number;
  bitRate?: number;
}

export interface SpeechOutcome {
  /** The file that was written. */
  file: string;
  bytes: number;
  provider: TtsProviderName;
  codec: SpeechCodec;
  /** One entry per candidate that was tried, in order. */
  attempts: string[];
  /** A note for the caller when the file differs from the request (a local WAV for an MP3 request). */
  note?: string;
}

/** A candidate that is not used for this request: it is not configured or cannot honour the request. */
class Skip extends Error {}

interface CloudCall {
  detail: string;
  /** The key to mask in the error text of this call. */
  secret: string;
  send(): Promise<Buffer>;
}

/** Checks a cloud candidate's settings and the request before any network call. A setting problem is a Skip. */
function cloudCall(provider: 'openai' | 'xai', job: SpeechJob): CloudCall {
  try {
    if (provider === 'openai') {
      if (job.sampleRate !== undefined || job.bitRate !== undefined) {
        throw new Skip('it does not take sample_rate or bit_rate');
      }
      const config = openAiSpeechConfig();
      return {
        detail: `model=${config.model}`,
        secret: config.apiKey,
        send: () => synthesizeOpenAi(config, { text: job.text, codec: job.codec, voice: job.voice }),
      };
    }
    const apiKey = xaiApiKey();
    const request: XaiSpeechRequest = {
      text: job.text,
      codec: job.codec,
      voice: job.voice,
      language: job.language,
      sampleRate: job.sampleRate,
      bitRate: job.bitRate,
    };
    return { detail: `voice=${job.voice ?? 'eve'}`, secret: apiKey, send: () => synthesizeXai(apiKey, request) };
  } catch (error) {
    if (error instanceof Skip) throw error;
    throw new Skip(error instanceof Error ? error.message : String(error));
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The sibling of an output path with the .wav suffix: a.mp3 becomes a.wav. */
export function wavSiblingOf(outputPath: string): string {
  const ext = extname(outputPath);
  return ext === '' ? `${outputPath}.wav` : `${outputPath.slice(0, -ext.length)}.wav`;
}

async function localSpeech(job: SpeechJob, attempts: string[]): Promise<SpeechOutcome> {
  const target = job.codec === 'wav' ? job.file : outputFile(wavSiblingOf(job.outputPath));
  let bytes: number;
  try {
    bytes = await synthesizeLocal(job.text, target);
  } catch (error) {
    throw new Error([...attempts, `local: failed: ${messageOf(error)}`].join('; '));
  }
  attempts.push('local: saved (the voice engine of the voice module)');
  const note =
    job.codec === 'mp3'
      ? `Note: the local engine writes WAV only, so ${basename(job.outputPath)} was replaced by ${basename(target)}.`
      : undefined;
  return { file: target, bytes, provider: 'local', codec: 'wav', attempts, note };
}

/** Runs the chain for one request. Resolves with the file that was written, or throws with every attempt. */
export async function runSpeechChain(job: SpeechJob, chain: readonly TtsProviderName[]): Promise<SpeechOutcome> {
  const attempts: string[] = [];
  for (const provider of candidateOrder(chain, job.codec)) {
    if (provider === 'local') return localSpeech(job, attempts);
    if (isExternalLLMDisabled()) {
      attempts.push(`${provider}: skipped (disableExternalLLM is set)`);
      continue;
    }
    let call: CloudCall;
    try {
      call = cloudCall(provider, job);
    } catch (error) {
      if (error instanceof Skip) {
        attempts.push(`${provider}: skipped (${error.message})`);
        continue;
      }
      throw error;
    }
    try {
      const bytes = await call.send();
      const size = writeAudio(job.file, bytes);
      attempts.push(`${provider}: saved (${call.detail})`);
      return { file: job.file, bytes: size, provider, codec: job.codec, attempts };
    } catch (error) {
      attempts.push(`${provider}: failed: ${maskSecrets(messageOf(error), call.secret)}`);
    }
  }
  throw new Error(`No speech provider produced the audio: ${attempts.join('; ')}`);
}
