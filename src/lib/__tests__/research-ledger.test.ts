import { describe, expect, it } from 'vitest';
import {
  evaluateResearchLedger,
  validateResearchEvidenceEntry,
  validateResearchPlanItem,
  type ResearchEvidenceEntry,
  type ResearchPlanItem,
} from '../research-ledger.js';

const item = (overrides: Partial<ResearchPlanItem> = {}): ResearchPlanItem => ({
  claim: 'The cache is invalidated on write',
  confidence: 'medium',
  unknowns: [],
  evidenceNeeded: ['cache code'],
  counterexampleQueries: ['cache stale after write'],
  sourceConflictPolicy: 'accept majority',
  dropCondition: 'x',
  verifierChecks: ['read the write path'],
  ...overrides,
});

const entry = (verdict: ResearchEvidenceEntry['verdict'], source: string): ResearchEvidenceEntry => ({
  source,
  confidence: 'high',
  verdict,
});

describe('evaluateResearchLedger', () => {
  it('accepts a claim with two supporting entries', () => {
    const verdict = evaluateResearchLedger(item(), [entry('support', 'a'), entry('support', 'b')]);
    expect(verdict.finalVerdict).toBe('accepted');
    expect(verdict.survivingSources).toEqual(['a', 'b']);
  });

  it('leaves a claim without entries uncertain with the reason', () => {
    const verdict = evaluateResearchLedger(item(), []);
    expect(verdict.finalVerdict).toBe('uncertain');
    expect(verdict.reason).toBe('no evidence collected for claim');
  });

  it('rejects a claim that only a counterexample contradicts, whatever the drop condition says', () => {
    const verdict = evaluateResearchLedger(item({ dropCondition: 'x' }), [entry('contradict', 'c')]);
    expect(verdict.finalVerdict).toBe('rejected');
    expect(verdict.reason).toBe('claim contradicted by counterexample with no supporting evidence: c');
  });

  it('rejects a support/contradiction conflict under the reject policy', () => {
    const verdict = evaluateResearchLedger(item({ sourceConflictPolicy: 'reject on conflict' }), [
      entry('support', 'a'),
      entry('contradict', 'c'),
    ]);
    expect(verdict.finalVerdict).toBe('rejected');
    expect(verdict.reason).toContain('sourceConflictPolicy rejected mixed support/contradiction');
  });

  it('rejects a support/contradiction conflict under accept majority with the unresolved-conflict reason', () => {
    const verdict = evaluateResearchLedger(item({ sourceConflictPolicy: 'accept majority' }), [
      entry('support', 'a'),
      entry('contradict', 'c'),
    ]);
    expect(verdict.finalVerdict).toBe('rejected');
    expect(verdict.reason).toBe('source conflict remains unresolved');
  });

  it('keeps a claim uncertain while one of its entries is uncertain', () => {
    const verdict = evaluateResearchLedger(item(), [entry('support', 'a'), entry('uncertain', 'b')]);
    expect(verdict.finalVerdict).toBe('uncertain');
    expect(verdict.reason).toBe('unresolved uncertainty remains');
  });

  it('rejects a claim whose drop condition matches a contradicting source', () => {
    const verdict = evaluateResearchLedger(item({ dropCondition: 'drop on counterexample' }), [
      entry('support', 'a'),
      entry('contradict', 'c'),
    ]);
    expect(verdict.finalVerdict).toBe('rejected');
    expect(verdict.reason).toBe('dropCondition matched by contradictory source: c');
  });

  it('rejects a claim whose drop condition says unresolved when a source is uncertain', () => {
    const verdict = evaluateResearchLedger(item({ dropCondition: 'drop while unresolved' }), [
      entry('support', 'a'),
      entry('uncertain', 'u'),
    ]);
    expect(verdict.finalVerdict).toBe('rejected');
    expect(verdict.reason).toBe('dropCondition matched by unresolved evidence: u');
  });
});

describe('validateResearchPlanItem', () => {
  it('accepts a complete item', () => {
    expect(validateResearchPlanItem(item())).toEqual({ valid: true, errors: [] });
  });

  it('requires at least one counterexample query', () => {
    const result = validateResearchPlanItem(item({ counterexampleQueries: [] }));
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('counterexampleQueries must contain at least 1 item(s)');
  });

  it('rejects an unknown confidence', () => {
    const result = validateResearchPlanItem(item({ confidence: 'certain' as ResearchPlanItem['confidence'] }));
    expect(result.errors).toContain('confidence must be one of: low, medium, high');
  });

  it.each(['claim', 'confidence', 'unknowns', 'evidenceNeeded', 'sourceConflictPolicy', 'dropCondition', 'verifierChecks'])(
    'rejects an item without %s',
    (field) => {
      const incomplete = { ...item() } as Record<string, unknown>;
      delete incomplete[field];
      const result = validateResearchPlanItem(incomplete as Partial<ResearchPlanItem>);
      expect(result.valid).toBe(false);
      expect(result.errors.some((error) => error.includes(field))).toBe(true);
    },
  );

  it.each([
    ['missing claim', (plan: Record<string, unknown>) => delete plan.claim, 'claim must be a non-empty string'],
    ['blank claim', (plan: Record<string, unknown>) => { plan.claim = '   '; }, 'claim must be a non-empty string'],
    ['blank unknowns element', (plan: Record<string, unknown>) => { plan.unknowns = ['ok', ' ']; }, 'unknowns[1] must be a non-empty string'],
    ['blank evidenceNeeded element', (plan: Record<string, unknown>) => { plan.evidenceNeeded = ['']; }, 'evidenceNeeded[0] must be a non-empty string'],
    ['blank counterexampleQueries element', (plan: Record<string, unknown>) => { plan.counterexampleQueries = [' ']; }, 'counterexampleQueries[0] must be a non-empty string'],
    ['blank verifierChecks element', (plan: Record<string, unknown>) => { plan.verifierChecks = ['']; }, 'verifierChecks[0] must be a non-empty string'],
  ])('rejects an item with %s', (_, mutate, message) => {
    const incomplete = { ...item() } as Record<string, unknown>;
    mutate(incomplete);
    const result = validateResearchPlanItem(incomplete as Partial<ResearchPlanItem>);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(message);
  });
});

describe('validateResearchEvidenceEntry', () => {
  it('rejects an unknown verdict and an empty source', () => {
    const result = validateResearchEvidenceEntry({
      source: ' ',
      confidence: 'high',
      verdict: 'maybe' as ResearchEvidenceEntry['verdict'],
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      'source must be a non-empty string',
      'verdict must be one of: support, contradict, uncertain',
    ]);
  });

  it('rejects an entry without confidence', () => {
    const result = validateResearchEvidenceEntry({ source: 'a', verdict: 'support' });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('confidence must be one of: low, medium, high');
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['unknown confidence', { source: 'a', confidence: 'certain', verdict: 'support' }, 'confidence must be one of: low, medium, high'],
    ['missing source', { confidence: 'high', verdict: 'support' }, 'source must be a non-empty string'],
    ['missing verdict', { source: 'a', confidence: 'high' }, 'verdict must be one of: support, contradict, uncertain'],
  ])('rejects an entry with %s', (_, entry, message) => {
    const result = validateResearchEvidenceEntry(entry as Partial<ResearchEvidenceEntry>);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(message);
  });
});
