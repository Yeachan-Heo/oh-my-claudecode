import { describe, expect, it } from 'vitest';
import { detectArchitectRejection, getArchitectVerificationPrompt } from '../../hooks/ralph/verifier.js';

type VerificationState = Parameters<typeof getArchitectVerificationPrompt>[0];

const state = {
  request_id: 'req-s5970',
  story_id: undefined,
  original_task: 'Ship the feature',
  completion_claim: 'Feature is done',
  verification_attempts: 0,
  max_verification_attempts: 3,
  architect_feedback: undefined,
} as unknown as VerificationState;

describe('ralph verifier: approval tag ownership', () => {
  it('[D05311] the main agent is not asked to print the approval tag that Stop reads only from the reviewer', () => {
    const prompt = getArchitectVerificationPrompt(state);

    expect(prompt).not.toMatch(/If APPROVED:[^\n]*Output the exact correlated approval tag/);
  });
});

describe('ralph verifier: reviewer verdict wording', () => {
  it('[D05314] a positive reviewer verdict that says nothing is incomplete or no error was found is not a rejection', () => {
    const verdict = 'Reviewer verdict: APPROVED. Every acceptance criterion is met with fresh evidence, nothing is incomplete, and no error was found in the test run.';

    expect(detectArchitectRejection(verdict).rejected).toBe(false);
  });
});
