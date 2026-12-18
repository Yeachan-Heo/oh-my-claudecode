/** Types of memory-model-call.mjs (the TypeScript import code imports it). */

export interface MemoryModelCallResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal?: string | null;
  timedOut: boolean;
  error: string | null;
}

/** One claude child call with the prompt on stdin. Resolves with the outcome; never rejects. */
export function runMemoryModelCall(options: {
  env: NodeJS.ProcessEnv;
  role: string;
  model: string;
  prompt: string;
  timeoutMs?: number;
}): Promise<MemoryModelCallResult>;
