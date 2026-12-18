import type { Server } from "node:http";

export const JEV_LOCAL_PATH: string;
export const JEV_LOCAL_DEFAULT_MODEL: string;
export const JEV_LOCAL_QUESTION_TIMEOUT_MS: number;

export interface JevLocalServerOptions {
  /** Base URL of the OpenAI-compatible engine (http or https). */
  backend: string;
  model?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  log?: (line: string) => void;
}

/** The HTTP server for one engine. Not listening yet: the caller calls listen(port, "127.0.0.1"). */
export function createJevLocalServer(options: JevLocalServerOptions): Server;
