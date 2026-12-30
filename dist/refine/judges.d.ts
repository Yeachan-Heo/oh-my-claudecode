/**
 * The judge pair. Two providers from the run's pinned pair score the same blind prompt: the candidate, the
 * criteria and the required reply shape. The prompt holds no goal, no earlier result and no author. A reply that
 * is missing, times out or does not parse is recorded as no score and is not retried.
 */
import type { Rubric } from '../../scripts/rubric-score.mjs';
export declare const MAX_PROMPT_BYTES: number;
export declare const JUDGE_TIMEOUT_MS = 300000;
export interface JudgeCriterion {
    id: string;
    score: number | null;
    evidence: string;
    reason: string;
}
export type JudgeAssessment = {
    provider: string;
    ok: true;
    criteria: JudgeCriterion[];
    blockers: unknown[];
} | {
    provider: string;
    ok: false;
    error: string;
};
export interface JudgePairAssessment {
    pairId: string;
    sha256: string;
    judges: JudgeAssessment[];
}
export declare function buildJudgePrompt(input: {
    candidateText: string;
    rubric: Rubric;
    rubricSha256: string;
}): string;
export declare function scanForSecrets(text: string): void;
export declare function parseJudgeResponse(text: string, rubric: Rubric): {
    criteria: JudgeCriterion[];
    blockers: unknown[];
};
/**
 * Production sender: runs `omc ask <provider> --read-only --prompt <prompt>` with the same entry point as this process. `omc ask` prints the path of
 * its artifact, not the reply: the reply is in the artifact's sidecar (.json), which OMC_ASK_ARTIFACT_JSON=1 writes (as extragoal reads it).
 */
export declare function askWithOmc(provider: string, prompt: string): Promise<string>;
export interface JudgePairOptions {
    runDir: string;
    pairId: string;
    candidatePath: string;
    providers: string[];
    ask: (provider: string, prompt: string) => Promise<string>;
    now?: Date;
}
export declare function runJudgePair(options: JudgePairOptions): Promise<JudgePairAssessment>;
