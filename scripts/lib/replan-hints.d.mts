export type ReplanHintKind = 'prefer' | 'avoid';
export type ReplanStrength = 'low' | 'medium' | 'high';

export interface ReplanHint {
  id: string;
  hint_kind: ReplanHintKind;
  topic: string | null;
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
  topic?: string | null;
  source_refs?: string[];
  expires_after_days?: number | string;
}

export interface ReplanHintPatch {
  summary?: string;
  strength?: string;
  topic?: string | null;
  expires_after_days?: number | string;
}

export interface ReplanHintOptions {
  now?: Date;
  thresholds: ReplanThresholds;
}

export class ReplanHintError extends Error {
  constructor(code: string, message: string);
  readonly code: string;
}

export function replanHintsStorePath(cwd: string): string;
export function replanDecisionsPath(cwd: string): string;
export function replanThresholdsFrom(preferMin: string | undefined, avoidMax: string | undefined): ReplanThresholds;
export function deriveReplanHints(rows: unknown[], thresholds: ReplanThresholds): ReplanHint[];
export function addReplanHint(cwd: string, input: ReplanHintInput, now?: Date): ReplanHint;
export function listReplanHints(cwd: string, options: ReplanHintOptions): ReplanHint[];
export function retireReplanHint(cwd: string, id: string, options: ReplanHintOptions): void;
export function editReplanHint(cwd: string, id: string, patch: ReplanHintPatch, options: ReplanHintOptions): ReplanHint;
export function buildReplanHintsBlock(hints: readonly ReplanHint[]): string;
export function replanHintsContext(cwd: string, thresholds: ReplanThresholds, now?: Date): string;
