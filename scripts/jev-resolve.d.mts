import type { JevCriteria, JevQuestions } from './lib/jev-points.mjs';

/** A question as the resolver sends it: `criteria` is a named map (choice, noul) or the ordered list of a score question's levels. */
export interface WireQuestion {
  [field: string]: unknown;
  criteria?: JevCriteria;
}

/** The endpoint's reply as validateJevResponse accepts it: one typed answer per question name. */
export interface JevResponse {
  [field: string]: unknown;
  answers: Record<string, { type: string; [field: string]: unknown }>;
}

/** The excerpt limit of one point: its OMC_JEV_EXCERPT_CHARS_<POINT> override, else the point default. */
export function resolveExcerptChars(point: string, env?: NodeJS.ProcessEnv): number;

/** The questions of one resolver call as the wire object, keyed by question name. */
export function serializeQuestions(questions: JevQuestions | null | undefined): Record<string, WireQuestion>;

/** Throws unless the reply is an object with a non-empty `answers` object whose entries each have a string `type`; returns the reply unchanged. */
export function validateJevResponse(body: unknown): JevResponse;
