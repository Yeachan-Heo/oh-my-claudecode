import type { MediaRequestOptions } from './media-jobs.mjs';

export declare const LETTA_VIDEO_MODEL: string;

export declare function videoProviderSwitch(env: Record<string, string | undefined>): 'letta' | undefined;

export declare function checkVideoParams(
  config: unknown,
  env: Record<string, string | undefined>,
  options: MediaRequestOptions,
  signal?: AbortSignal,
): Promise<Record<string, unknown>>;

export declare const lettaVideoAdapter: {
  name: string;
  available(kind: string, config: unknown, env: Record<string, string | undefined>): boolean;
  start(args: Record<string, unknown>): Promise<{ base: string; id: string }>;
  poll(
    handle: { base: string; id: string },
    options: { env: Record<string, string | undefined>; signal?: AbortSignal },
  ): Promise<{ state: string; error?: string }>;
  /** Receives the context media-worker.mjs sends to every adapter (MediaAdapter.download); this adapter reads only env. */
  download(
    handle: { base: string; id: string },
    options: { env: Record<string, string | undefined>; kind: string; config: unknown; signal?: AbortSignal },
  ): Promise<{ url: string; trustedBase: string; headers: Record<string, string> }>;
};
