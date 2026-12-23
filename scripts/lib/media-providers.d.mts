import type { MediaArtifact, MediaKind } from './media-jobs.mjs';

export type MediaProviderName = 'fal' | 'command' | 'gateway' | 'letta';

export interface MediaModelConfig {
  primary: MediaProviderName | undefined;
  fallbacks: MediaProviderName[];
  timeoutMs: number | undefined;
  retries: number;
  fal: string | undefined;
  gateway: string | undefined;
  command: string[] | undefined;
  letta: string | undefined;
}

/** Per-job parameters of video_generate that the letta provider sends; the other providers ignore them. */
export interface MediaParams {
  duration?: number;
  resolution?: string;
  aspect_ratio?: string;
}

export interface MediaConfig {
  maxBytes: number;
  falBaseUrl: string;
  gatewayBaseUrl: string | undefined;
  models: Record<MediaKind, MediaModelConfig>;
}

export type MediaEnv = Record<string, string | undefined>;

export type MediaPollResult = { state: 'running' } | { state: 'done' } | { state: 'failed'; error: string };

export interface MediaDownload {
  url?: string;
  file?: string;
  /** The adapter's own base URL: a URL on the same origin is fetched without the address check. */
  trustedBase?: string;
  /** Request headers for a URL on the trusted origin only (the key of the provider). */
  headers?: Record<string, string>;
}

export interface SavedMedia extends MediaArtifact {
  path: string;
}

export interface MediaAdapter<H = unknown> {
  readonly name: MediaProviderName;
  available(kind: MediaKind, config: MediaConfig, env: MediaEnv): boolean;
  start(request: {
    kind: MediaKind;
    prompt: string;
    idempotencyKey?: string;
    params?: MediaParams;
    config: MediaConfig;
    env: MediaEnv;
    deadline?: number;
    signal?: AbortSignal;
  }): Promise<H>;
  poll(handle: H, context: { env: MediaEnv; signal?: AbortSignal }): Promise<MediaPollResult>;
  download(handle: H, context: { env: MediaEnv; kind: MediaKind; config: MediaConfig; signal?: AbortSignal }): Promise<MediaDownload>;
  cancel?(handle: H, context: { env: MediaEnv }): void | Promise<void>;
}

export const DEFAULT_MAX_BYTES: number;
export const DEFAULT_TIMEOUT_MS: number;
export const MUSIC_MIN_TIMEOUT_MS: number;
export const RESULT_GRACE_MS: number;
export const DEFAULT_FAL_BASE_URL: string;
export const PROVIDER_NAMES: readonly MediaProviderName[];
export const ADAPTERS: Record<MediaProviderName, MediaAdapter<any>>;
export function isAllowedMediaUrl(value: string): boolean;
export function readMediaConfig(configDir?: string): MediaConfig;
export function timeoutFor(kind: MediaKind, config: MediaConfig): number;
export function providerMessage(error: unknown, env: MediaEnv): string;
export function providerChain(
  kind: MediaKind,
  config: MediaConfig,
  env: MediaEnv,
  requested: string | undefined,
): MediaProviderName[];
export function saveDownload(
  download: MediaDownload,
  destBase: string,
  maxBytes: number,
  deadline?: number,
  signal?: AbortSignal,
): Promise<SavedMedia>;
