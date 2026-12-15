/**
 * Types for scripts/lib/jev-points.mjs (the judgment-point registry data
 * module), so TypeScript code (src/hooks/jev and its tests) can import the
 * registry the same way it imports scripts/lib/jev-breaker.mjs.
 */

export type JevPointStatus = 'experimental' | 'opt-in-evidenced' | 'retired';

/** The endpoint's documented shape for a named score question's instructions. */
export interface JevNamedInstructions {
  question: string;
  compare: string[];
  focus: string;
}

export type JevInstructions = string | JevNamedInstructions;

/** Criteria shapes: a named map (choice, noul), an ordered list (score), or the named form's {what} entries (score). */
export type JevCriteria = Record<string, string> | string[] | Array<{ what: string }>;

export interface JevQuestionDef {
  type: 'choice' | 'score' | 'noul';
  instructions: JevInstructions;
  criteria?: JevCriteria;
}

/** One resolver call's questions: name -> definition. */
export type JevQuestions = Record<string, JevQuestionDef>;

/** Env-variant texts of the script-side model-routing questions. */
export interface JevModelRoutingEnvVariants {
  hints: { effortInstructionsSuffix: string; modelTierHaikuSuffix: string };
  dataNote: { effortInstructionsInsert: string };
  fable: { modelTierCriterion: string };
}

/** A sending path's questions, in resolver-call order. */
export interface JevPointVariant {
  questionSets: JevQuestions[];
  /** model-routing only: the env-variant texts the script side applies. */
  envVariants?: JevModelRoutingEnvVariants;
  /** session-routing only: the point shares the model-routing questions. */
  sharedWith?: string;
}

/** The compaction module's question shapes (hooks/jev-compaction.mjs). */
export interface JevCompactionHookVariant {
  main: JevQuestionDef;
  mainNamedTemplate: {
    type: 'score';
    instructions: {
      question: string;
      compare: string[];
      focus: string;
    };
    criteria: Array<{ what: string }>;
  };
  pastes: JevQuestions;
  blocks: {
    question: string;
    focus: string;
    levels: string[];
    rules: string;
    sharedInstructionsTemplate: string;
  };
}

export interface JevPoint {
  status: JevPointStatus;
  /** Version of the model the point's thresholds were calibrated on, or "not recorded". */
  calibrationModel: string;
  /** Gate-type points wait on the Jev verdict; detector-type do not. */
  blocking: boolean;
  /** Host event that asks the point (documentation). */
  event: string;
  /** Hook script or module that asks the point (documentation). */
  hook: string;
  /** One-line decision summary (documentation). */
  summary: string;
  variants: Record<string, JevPointVariant | JevCompactionHookVariant>;
}

export const REGISTRY_VERSION: number;
export const NAMED_ONLY_POINTS: string[];
export const DEFAULT_EXCERPT_CHARS: number;
export const POINT_DEFAULT_EXCERPT_CHARS: Record<string, number>;
export const POINT_PRIORITY: Record<string, 'high' | 'medium' | 'low'>;
export const PRIORITY_SHARE: Record<'high' | 'medium' | 'low', number>;
export const BREAKER_SECONDS: { transient: number; account: number; noResponse: number };
export const BREAKER_MAX_SECONDS: number;
export const NOUL_YES_THRESHOLD: number;
export const JEV_POINTS: Record<string, JevPoint>;
export const JEV_POINT_NAMES: string[];
/** The OMC_JEV_PROFILE names. */
export const JEV_PROFILE_NAMES: string[];
/** The points a profile opts in, in registry order; undefined for a name that is not a profile. */
export function profilePoints(profile: string): string[] | undefined;
