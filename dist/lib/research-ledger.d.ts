/**
 * Validation and verdict rules of the research ledger (research_ledger tool). Ported from gajae-code
 * (MIT licence), packages/coding-agent/src/research-plan/ledger.ts: the same rules, with OMC field names
 * (evidence entries are looked up by claimId in the tool, and carry `note` instead of `notes`).
 * The ledger verdict omits the unresolved-unknowns list, which the tool does not report.
 */
export type ResearchPlanConfidence = 'low' | 'medium' | 'high';
export type ResearchEvidenceVerdict = 'support' | 'contradict' | 'uncertain';
export interface ResearchPlanItem {
    claim: string;
    confidence: ResearchPlanConfidence;
    unknowns: string[];
    evidenceNeeded: string[];
    counterexampleQueries: string[];
    sourceConflictPolicy: string;
    dropCondition: string;
    verifierChecks: string[];
}
export interface ResearchEvidenceEntry {
    source: string;
    confidence: ResearchPlanConfidence;
    verdict: ResearchEvidenceVerdict;
    note?: string;
}
export interface ResearchLedgerVerdict {
    finalVerdict: 'accepted' | 'rejected' | 'uncertain';
    /** Why the claim is rejected or uncertain. Absent when accepted. */
    reason?: string;
    /** Sources that support the claim and were not overruled. */
    survivingSources: string[];
}
export interface ResearchValidationResult {
    valid: boolean;
    errors: string[];
}
export declare function validateResearchPlanItem(item: Partial<ResearchPlanItem>): ResearchValidationResult;
export declare function validateResearchEvidenceEntry(entry: Partial<ResearchEvidenceEntry>): ResearchValidationResult;
/**
 * Verdict for one claim from its evidence entries. The caller passes only the entries of this claim.
 * The entries are validated when they are written, so they are not validated again here.
 */
export declare function evaluateResearchLedger(item: ResearchPlanItem, evidence: readonly ResearchEvidenceEntry[]): ResearchLedgerVerdict;
