export type ReplanHintKind = 'prefer' | 'avoid';
export type ReplanStrength = 'low' | 'medium' | 'high';

export interface ReplanHint {
  id: string;
  hint_kind: ReplanHintKind;
  strength: ReplanStrength;
  summary: string;
  source_refs: string[];
  created_at: string;
  expires_after_days: number;
  hard_gate: false;
}

export interface ReplanThresholds {
  preferMin: number;
  avoidMax: number;
}

/** Input of a manual hint. Values are checked by addReplanHint; the strings come straight from the command line. */
export interface ReplanHintInput {
  hint_kind: string;
  summary: string;
  strength?: string;
  source_refs: string[];
  expires_after_days?: number;
}

export interface ReplanHintPatch {
  summary?: string;
  strength?: string;
  expires_after_days?: number;
}

export interface ReplanHintOptions {
  now?: Date;
  thresholds: ReplanThresholds;
  /** The plan being handled; its decisions file feeds the derived hints. Omitted: the legacy decisions file. */
  planId?: string;
}

export class ReplanHintError extends Error {
  code: string;
  constructor(code: string, message: string);
}

export function replanHintsStorePath(omcRoot: string): string;
export function replanDecisionsPath(omcRoot: string, planId?: string): string;
export function replanThresholdsFrom(preferMin: string | undefined, avoidMax: string | undefined): ReplanThresholds;
export function deriveReplanHints(rows: unknown[], thresholds: ReplanThresholds): ReplanHint[];
export function addReplanHint(omcRoot: string, input: ReplanHintInput, now?: Date): ReplanHint;
export function listReplanHints(omcRoot: string, options: ReplanHintOptions): ReplanHint[];
export function retireReplanHint(omcRoot: string, id: string, options: ReplanHintOptions): void;
export function editReplanHint(omcRoot: string, id: string, patch: ReplanHintPatch, options: ReplanHintOptions): ReplanHint;
export function buildReplanHintsBlock(hints: readonly ReplanHint[]): string;
export function replanHintsContext(
  omcRoot: string,
  thresholds: ReplanThresholds,
  options?: { now?: Date; planId?: string },
): string;
