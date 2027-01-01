/** Types of observation-corpus.mjs (the TypeScript CLI imports it). */

export interface CorpusFilters {
  query?: string | null;
  types?: string[] | string | null;
  concepts?: string[] | string | null;
  files?: string[] | string | null;
  /** A date string or milliseconds since the epoch. */
  dateStart?: string | number | null;
  dateEnd?: string | number | null;
  /** 1..500, default 50. */
  limit?: number;
}

export interface CorpusSummary {
  name: string;
  count: number;
  primed: boolean;
}

/** One call of the model: resolves with the exit code and the output, never rejects. */
export type CorpusRunModel = (call: { args: string[]; cwd: string; prompt: string }) => Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
  timedOut: boolean;
}>;

export function checkCorpusName(name: string): string;

export function buildCorpus(options: { omcRoot: string; eventsRoot: string; name: string; filters?: CorpusFilters }): { name: string; count: number; file: string };

export function listCorpora(omcRoot: string): CorpusSummary[];

export function primeCorpus(options: { omcRoot: string; name: string; runModel?: CorpusRunModel; sessionId?: string }): Promise<{ sessionId: string }>;

export function queryCorpus(options: { omcRoot: string; name: string; question: string; runModel?: CorpusRunModel }): Promise<{ answer: string; reprimed: boolean }>;

export function rebuildCorpus(options: { omcRoot: string; eventsRoot: string; name: string; filters?: CorpusFilters; runModel?: CorpusRunModel }): Promise<{ name: string; count: number; file: string; sessionId: string }>;
