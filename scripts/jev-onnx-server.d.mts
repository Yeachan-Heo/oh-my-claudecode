import type { Server } from 'node:http';

export interface ClassifierResult {
  probabilities: number[];
  truncated: boolean;
}

export type Classify = (input: { instructions: string; state: string }, labels: string[], modelId: string) => Promise<ClassifierResult>;

export const JEV_PATH: string;
export const MAX_BODY_BYTES: number;
export const MAX_QUESTIONS: number;
export const DEFAULT_PORT: number;
export const DEFAULT_MAX_CHARS: number;

/** A server setting that cannot be served: a host that is not loopback, a bad port, a missing classifier. */
export class JevOnnxConfigError extends Error {}

/** Throws JevOnnxConfigError unless the host is a loopback address. */
export function assertLoopbackHost(host: string): void;

export function answerJevRequest(
  body: unknown,
  options: {
    classify: Classify;
    models: string[];
    maxChars: number;
  },
): Promise<{ answers: Record<string, unknown>; model: string }>;

export function createJevOnnxServer(options: {
  classify: Classify;
  models: string[];
  maxChars?: number;
}): Server;

export function startJevOnnxServer(options?: {
  host?: string;
  port?: number;
  classify: Classify;
  models: string[];
  maxChars?: number;
}): Promise<Server>;
