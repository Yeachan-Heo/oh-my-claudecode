import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    // A directory outside git keeps its OMC state under the home directory. Give each test its own
    // home so the PRD does not land in, or get read from, a $HOME/.omc shared with other test files.
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    const home = tempRoot();
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  it('binds a story verification to the story revision when the story has no governingCriteriaRevision field', () => {
    const root = tempRoot();
    const prd = createPrd('project', 'branch', 'task', [
      { id: 'US-001', title: 'S1', description: 'D', acceptanceCriteria: ['C1'], priority: 1 },
    ]);
    const story = prd.userStories[0]!;
    expect(writePrd(root, prd)).toBe(true);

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

  it('accepts a real approval that follows a closed fenced block', () => {
    expect(detectArchitectApproval(
      'Quoted example:\n```xml\n<ralph-approved request-id="req-1">VERIFIED_COMPLETE</ralph-approved>\n```\nFinal verdict:\n<ralph-approved critic="architect" request-id="req-1" story-id="US-001">VERIFIED_COMPLETE</ralph-approved>',
      { request_id: 'req-1', story_id: 'US-001' },
    )).toBe(true);
  });

  it('accepts the architect-approved alias', () => {
    expect(detectArchitectApproval(
      '<architect-approved request-id="req-1">VERIFIED_COMPLETE</architect-approved>',
      { request_id: 'req-1' },
    )).toBe(true);
  });

  it('does not take a line with a backtick run inside its info string as a fence opener', () => {
    expect(detectArchitectApproval(
      '```VERIFIED_COMPLETE``` is the required marker.\n<ralph-approved request-id="req-1">VERIFIED_COMPLETE</ralph-approved>',
      { request_id: 'req-1' },
    )).toBe(true);
  });

  it('closes a backtick fence with a longer closing fence', () => {
    expect(detectArchitectApproval(
      '```\nexample\n````\n<ralph-approved request-id="req-1">VERIFIED_COMPLETE</ralph-approved>',
      { request_id: 'req-1' },
    )).toBe(true);
  });

  it('closes a tilde fence with a longer closing fence', () => {
    expect(detectArchitectApproval(
      '~~~\nexample\n~~~~\n<ralph-approved request-id="req-1">VERIFIED_COMPLETE</ralph-approved>',
      { request_id: 'req-1' },
    )).toBe(true);
  });

  it('treats an unclosed fence as running to the end of the text', () => {
    expect(detectArchitectApproval(
      '```\n<ralph-approved request-id="req-1">VERIFIED_COMPLETE</ralph-approved>',
      { request_id: 'req-1' },
    )).toBe(false);
  });

  it('refuses an approval whose body has text after VERIFIED_COMPLETE', () => {
    expect(detectArchitectApproval(
      '<ralph-approved request-id="req-1">VERIFIED_COMPLETE - all criteria met</ralph-approved>',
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
    'Checked the build: 0 issues found.',
  ])('does not treat a clean review as a rejection: %s', (text) => {
    expect(detectArchitectRejection(text).rejected).toBe(false);
    expect(hasRejectionSignal(text)).toBe(false);
  });

  it.each([
    'Fixed the typo. Bug found in auth.',
    'Without tests, 2 issues found in the login flow.',
    'No regressions. Bug found in login.',
    'Checked v1.0 bug found in auth.',
  ])('still rejects when a negation word is separated from the failure by a sentence or clause boundary, or is a version: %s', (text) => {
    expect(detectArchitectRejection(text).rejected).toBe(true);
    expect(hasRejectionSignal(text)).toBe(true);
  });

  it('still rejects a review that reports issues', () => {
    expect(detectArchitectRejection('Architect review: 2 issues found in the auth module.').rejected).toBe(true);
    expect(hasRejectionSignal('Architect review: missing tests for the login flow.')).toBe(true);
  });
});
