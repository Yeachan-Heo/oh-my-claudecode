import type { JevQuestions } from './lib/jev-points.mjs';

/** A question as the resolver sends it: `criteria` is the ordered list of a score question's levels. */
export interface WireQuestion {
  [field: string]: unknown;
  criteria?: string[];
}

/** The excerpt limit of one point: its OMC_JEV_EXCERPT_CHARS_<POINT> override, else the point default. */
export function resolveExcerptChars(point: string, env?: NodeJS.ProcessEnv): number;

/** The questions of one resolver call as the wire object, keyed by question name. */
export function serializeQuestions(questions: JevQuestions | null | undefined): Record<string, WireQuestion>;
