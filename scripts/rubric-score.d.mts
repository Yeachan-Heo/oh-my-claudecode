export interface RubricCriterion {
  name: string;
  weight: number;
}

export interface RubricsFile {
  source: string;
  scale: { min: number; max: number };
  criterionMinimum: number;
  aggregateTarget: number;
  profiles: Record<string, { criteria: RubricCriterion[] }>;
}

export interface Rubric {
  profile: string;
  criterionMinimum: number;
  aggregateTarget: number;
  criteria: RubricCriterion[];
}

export type RubricVerdict = 'pass' | 'fail' | 'unverified';

export interface RubricResult {
  aggregate: number;
  failingCriteria: string[];
  unverifiedCriteria: string[];
  verdict: RubricVerdict;
}

export class RubricChangedError extends Error {
  readonly runDir: string;
  constructor(runDir: string);
}

export function loadRubrics(): RubricsFile;
export function profileRubric(profile: string, rubrics?: RubricsFile): Rubric;
export function scoreRubric(rubric: Rubric, scores: readonly (number | null)[]): RubricResult;
export function freezeRubric(runDir: string, rubric: Rubric): { sha256: string; created: boolean };
/** Whether argv1 is the file of this module (realpath, file name rubric-score.mjs): the omc bundle does not count as its entry point. */
export function isEntryPoint(argv1: string | undefined, moduleUrl: string): boolean;
