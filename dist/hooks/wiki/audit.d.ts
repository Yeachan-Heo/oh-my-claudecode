/**
 * Wiki Relation Audit
 *
 * Quality gate for typed relations (graph mode). The audit draws a fixed sample of
 * relations with their evidence quotes; the agent judges each one; the verdicts give
 * precision, which is logged to log.md.
 */
export interface WikiRelationVerdict {
    /** Sample id printed by a previous audit call */
    id: string;
    /** Whether the relation is right: the entity is real and the evidence states it */
    correct: boolean;
}
/**
 * Run the relation audit.
 * Without verdicts it returns the sample for judging. With verdicts it covers the whole
 * sample once, computes precision, logs it, and warns when precision is below target.
 */
export declare function runWikiRelationAudit(root: string, input: {
    verdicts?: WikiRelationVerdict[];
}): string;
