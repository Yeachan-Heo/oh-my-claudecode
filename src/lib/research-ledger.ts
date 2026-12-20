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

const CONFIDENCE_VALUES = new Set<ResearchPlanConfidence>(['low', 'medium', 'high']);
const EVIDENCE_VERDICTS = new Set<ResearchEvidenceVerdict>(['support', 'contradict', 'uncertain']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateStringArray(value: unknown, field: string, minLength = 1): string[] {
  if (!Array.isArray(value)) return [`${field} must be an array`];
  if (value.length < minLength) return [`${field} must contain at least ${minLength} item(s)`];
  return value.flatMap((item, index) =>
    isNonEmptyString(item) ? [] : [`${field}[${index}] must be a non-empty string`],
  );
}

export function validateResearchPlanItem(item: Partial<ResearchPlanItem>): ResearchValidationResult {
  const errors: string[] = [];
  if (!isNonEmptyString(item.claim)) errors.push('claim must be a non-empty string');
  if (!item.confidence || !CONFIDENCE_VALUES.has(item.confidence)) {
    errors.push('confidence must be one of: low, medium, high');
  }
  errors.push(...validateStringArray(item.unknowns, 'unknowns', 0));
  errors.push(...validateStringArray(item.evidenceNeeded, 'evidenceNeeded'));
  errors.push(...validateStringArray(item.counterexampleQueries, 'counterexampleQueries'));
  if (!isNonEmptyString(item.sourceConflictPolicy)) errors.push('sourceConflictPolicy must be a non-empty string');
  if (!isNonEmptyString(item.dropCondition)) errors.push('dropCondition must be a non-empty string');
  errors.push(...validateStringArray(item.verifierChecks, 'verifierChecks'));
  return { valid: errors.length === 0, errors };
}

export function validateResearchEvidenceEntry(entry: Partial<ResearchEvidenceEntry>): ResearchValidationResult {
  const errors: string[] = [];
  if (!isNonEmptyString(entry.source)) errors.push('source must be a non-empty string');
  if (!entry.confidence || !CONFIDENCE_VALUES.has(entry.confidence)) {
    errors.push('confidence must be one of: low, medium, high');
  }
  if (!entry.verdict || !EVIDENCE_VERDICTS.has(entry.verdict)) {
    errors.push('verdict must be one of: support, contradict, uncertain');
  }
  return { valid: errors.length === 0, errors };
}

function lower(value: string): string {
  return value.toLowerCase();
}

function matchesDropCondition(item: ResearchPlanItem, evidence: readonly ResearchEvidenceEntry[]): string | undefined {
  const condition = lower(item.dropCondition);
  const contradiction = evidence.find((entry) => entry.verdict === 'contradict');
  if (contradiction && /(counterexample|contradict|conflict|falsif)/.test(condition)) {
    return `dropCondition matched by contradictory source: ${contradiction.source}`;
  }
  const unresolved = evidence.find((entry) => entry.verdict === 'uncertain');
  if (unresolved && /(unknown|unresolved|uncertain)/.test(condition)) {
    return `dropCondition matched by unresolved evidence: ${unresolved.source}`;
  }
  return undefined;
}

function sourceConflictReason(item: ResearchPlanItem, evidence: readonly ResearchEvidenceEntry[]): string | undefined {
  const supporting = evidence.filter((entry) => entry.verdict === 'support');
  const contradicting = evidence.filter((entry) => entry.verdict === 'contradict');
  if (supporting.length === 0 || contradicting.length === 0) return undefined;
  const policy = lower(item.sourceConflictPolicy);
  if (/(reject|drop|do not accept|prefer contradiction|requires resolution)/.test(policy)) {
    return `sourceConflictPolicy rejected mixed support/contradiction (${supporting.length} support, ${contradicting.length} contradict)`;
  }
  return 'source conflict remains unresolved';
}

/**
 * Verdict for one claim from its evidence entries. The caller passes only the entries of this claim.
 * The entries are validated when they are written, so they are not validated again here.
 */
export function evaluateResearchLedger(
  item: ResearchPlanItem,
  evidence: readonly ResearchEvidenceEntry[],
): ResearchLedgerVerdict {
  if (evidence.length === 0) {
    return { finalVerdict: 'uncertain', reason: 'no evidence collected for claim', survivingSources: [] };
  }
  const supporting = evidence.filter((entry) => entry.verdict === 'support');
  const firstContradiction = evidence.find((entry) => entry.verdict === 'contradict');
  let dropReason = matchesDropCondition(item, evidence) ?? sourceConflictReason(item, evidence);
  // A counterexample with no surviving support falsifies the claim regardless of how the
  // dropCondition / sourceConflictPolicy prose is worded. Without this, a purely contradicted
  // claim would slip through as "uncertain" and reopen the hallucination survival path the
  // evidence ledger exists to close (a contested claim already rejects via sourceConflictReason).
  if (!dropReason && firstContradiction && supporting.length === 0) {
    dropReason = `claim contradicted by counterexample with no supporting evidence: ${firstContradiction.source}`;
  }
  const survivingSources = supporting.map((entry) => entry.source);
  if (dropReason) return { finalVerdict: 'rejected', reason: dropReason, survivingSources };
  const uncertain = evidence.some((entry) => entry.verdict === 'uncertain');
  if (uncertain || supporting.length === 0) {
    return {
      finalVerdict: 'uncertain',
      reason: uncertain ? 'unresolved uncertainty remains' : 'no supporting evidence survived verification',
      survivingSources,
    };
  }
  return { finalVerdict: 'accepted', survivingSources };
}
