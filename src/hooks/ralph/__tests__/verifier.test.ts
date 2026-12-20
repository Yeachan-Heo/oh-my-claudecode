import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { createPrd, getStoryGoverningCriteriaRevision, readPrd, writePrd } from '../prd.js';
import {
  detectArchitectApproval,
  detectArchitectRejection,
  hasRejectionSignal,
  startVerification,
} from '../verifier.js';

const tempRoots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-ralph-verifier-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ralph verifier criteria revision', () => {
  it('binds a story verification to the story revision when the story has no governingCriteriaRevision field', () => {
    const root = tempRoot();
    const prd = createPrd('project', 'branch', 'task', [
      { id: 'US-001', title: 'S1', description: 'D', acceptanceCriteria: ['C1'], priority: 1 },
    ]);
    const story = prd.userStories[0]!;
    writePrd(root, prd);

    const state = startVerification(root, 'US-001 complete', 'task', 'architect', undefined, story);

    expect(state.criteria_revision).toBe(getStoryGoverningCriteriaRevision(story));
    expect(state.criteria_revision).toBe(readPrd(root)!.userStories[0]!.governingCriteriaRevision);
  });
});

describe('detectArchitectApproval', () => {
  it('accepts a correlated approval whose body is exactly VERIFIED_COMPLETE', () => {
    expect(detectArchitectApproval(
      '<ralph-approved critic="architect" request-id="req-1" story-id="US-001">VERIFIED_COMPLETE</ralph-approved>',
      { request_id: 'req-1', story_id: 'US-001' },
    )).toBe(true);
  });

  it('rejects a body that only contains VERIFIED_COMPLETE as part of a negation', () => {
    expect(detectArchitectApproval(
      '<ralph-approved critic="architect" request-id="req-1" story-id="US-001">NOT VERIFIED_COMPLETE - auth tests failed</ralph-approved>',
      { request_id: 'req-1', story_id: 'US-001' },
    )).toBe(false);
  });

  it('does not let an approval tag span into later prose', () => {
    expect(detectArchitectApproval(
      '<ralph-approved request-id="req-1">REJECTED</ralph-approved>\nDo not emit VERIFIED_COMPLETE.\n</ralph-approved>',
      { request_id: 'req-1' },
    )).toBe(false);
  });

  it('ignores an approval tag quoted inside a fenced code block', () => {
    expect(detectArchitectApproval(
      'Rejected. Do not output:\n```xml\n<ralph-approved critic="architect" request-id="req-1">VERIFIED_COMPLETE</ralph-approved>\n```',
      { request_id: 'req-1' },
    )).toBe(false);
  });
});

describe('detectArchitectRejection', () => {
  it.each([
    'Architect review: No issues found. All acceptance criteria are satisfied.',
    'Zero bugs detected and no errors found. Implementation looks solid.',
    'Verified: no missing tests or implementation gaps.',
    'Fixed the bug found in issue #42; all tests now pass.',
  ])('does not treat a clean review as a rejection: %s', (text) => {
    expect(detectArchitectRejection(text).rejected).toBe(false);
    expect(hasRejectionSignal(text)).toBe(false);
  });

  it('still rejects a review that reports issues', () => {
    expect(detectArchitectRejection('Architect review: 2 issues found in the auth module.').rejected).toBe(true);
    expect(hasRejectionSignal('Architect review: missing tests for the login flow.')).toBe(true);
  });
});
