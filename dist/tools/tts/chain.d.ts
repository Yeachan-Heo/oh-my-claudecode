/**
 * The candidate chain of tts: OMC_TTS_CHAIN names the cloud speech providers in the order they are tried (default
 * openai, xai). A cloud candidate that is not configured, is refused by disableExternalLLM, or fails is recorded and
 * the next one is tried. There is no local candidate.
 */
import type { Persona } from './persona.js';
import { type SpeechCodec } from './output.js';
export declare const TTS_PROVIDERS: readonly ["openai", "xai", "letta"];
export type TtsProviderName = (typeof TTS_PROVIDERS)[number];
export declare const DEFAULT_TTS_CHAIN: readonly TtsProviderName[];
/** The chain from OMC_TTS_CHAIN, or the default when it is unset. A name that is not a provider is an error. */
export declare function ttsChain(raw?: string | undefined): TtsProviderName[];
/** The order in which the candidates are tried. A preferred provider (the persona's) that is in the chain moves to the front. */
export declare function candidateOrder(chain: readonly TtsProviderName[], preferred?: TtsProviderName): TtsProviderName[];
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
/** The word-timing file beside an audio file: a.mp3 becomes a.json. */
export declare function timingSiblingOf(file: string): string;
/** Runs the chain for one request. Resolves with the file that was written, or throws with every attempt. */
export declare function runSpeechChain(job: SpeechJob, chain: readonly TtsProviderName[]): Promise<SpeechOutcome>;
