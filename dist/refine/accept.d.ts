/**
 * Acceptance of one refinement round. The controller decides, not the model.
 *
 * Each judge's aggregate comes from scoreRubric. The conservative score of a round is the lower of the two judge
 * aggregates. A candidate is kept only when the conservative score rises above the incumbent, the guards pass, no
 * criterion falls below the minimum more than before, no blocker is added, and the two judges differ by at most 10
 * points. A tie, a rejection and an unchanged candidate are no progress. Two rounds of no progress stop the run.
 */
import { type RubricResult } from '../../scripts/rubric-score.mjs';
import type { JudgeAssessment } from './judges.js';
import { type StopReason } from './ledger.js';
export declare const MAX_JUDGE_GAP = 10;
export interface ScoredJudge {
    aggregate: number;
    verdict: RubricResult['verdict'];
    failingCriteria: string[];
    unverifiedCriteria: string[];
    blockers: number;
}
export interface Incumbent {
    conservative: number;
    failing: number;
    blockers: number;
}
export type RoundVerdict = 'pass' | 'fail' | 'unverified' | 'incomplete';
export interface RoundDecision {
    kept: boolean;
    progress: boolean;
    reason: string;
    verdict: RoundVerdict;
    conservative: number;
    disagreement: number;
    failing: number;
    blockers: number;
}
export declare function baselineOf(judges: ScoredJudge[]): Incumbent;
export declare function judgeRound(input: {
    incumbent: Incumbent;
    judges: ScoredJudge[];
    guardsPassed: boolean;
}): RoundDecision;
/** Stop rule over candidate rounds in order: the round limit, or two consecutive rounds without progress. */
export declare function stopReason(rows: Array<{
    progress: boolean;
}>, maxRounds: number): StopReason | undefined;
interface IterationRow {
    round: number;
    kind: 'original' | 'candidate' | 'best';
    pairId: string;
    sha256: string;
    rubricSha256: string;
    rubricVersion: number;
    verdict: RoundVerdict;
    kept: boolean;
    progress: boolean;
    reason: string;
    conservative: number | null;
    failing: number | null;
    blockers: number | null;
    disagreement: number | null;
    guardsPassed: boolean;
    targetMet: boolean;
    at: string;
}
export interface RecordOptions {
    runDir: string;
    /** 0 scores the original; 1 and up score a candidate. */
    round: number;
    /** Set to 'best' to rescore the kept candidate after a rubric correction. */
    kind?: 'candidate' | 'best';
    candidatePath: string;
    assessment: {
        pairId: string;
        sha256: string;
        judges: JudgeAssessment[];
    };
    guardsPassed: boolean;
    now?: Date;
}
/**
 * Scores one assessment against the frozen rubric and appends one row to iterations.jsonl. The row is the only
 * place a round counts. A round with an incomplete judge is recorded as incomplete and is no progress.
 */
export declare function recordAssessment(options: RecordOptions): IterationRow & {
    judges: unknown[];
};
export {};
