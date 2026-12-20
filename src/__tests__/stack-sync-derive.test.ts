import { describe, expect, it } from 'vitest';
import {
  buildStackSyncPrompt,
  deriveStackLifecycle,
  sanitizeStackText,
} from '../features/stack-sync/derive.js';
import type { StackLayerEvidence } from '../features/stack-sync/derive.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

function layer(overrides: Partial<StackLayerEvidence> = {}): StackLayerEvidence {
  return {
    child: { state: 'OPEN', headRefName: 'feat/two', baseRefName: 'feat/one', headRefOid: SHA_B },
    parent: { state: 'OPEN', headRefName: 'feat/one', baseRefName: 'main', headRefOid: SHA_A },
    mergeBaseOid: SHA_A,
    blockers: [],
    ...overrides,
  };
}

describe('deriveStackLifecycle', () => {
  it('asks for a retarget when the parent merged and the child still targets its branch', () => {
    const result = deriveStackLifecycle(layer({
      parent: { state: 'MERGED', headRefName: 'feat/one', baseRefName: 'main', headRefOid: SHA_A },
    }));
    expect(result).toMatchObject({ state: 'upstream-merged-retarget', actionable: true });
  });

  it('asks for an update when the parent head moved past the child base', () => {
    const result = deriveStackLifecycle(layer({
      parent: { state: 'OPEN', headRefName: 'feat/one', baseRefName: 'main', headRefOid: SHA_C },
    }));
    expect(result).toMatchObject({ state: 'upstream-updated-stale', actionable: true });
  });

  it('reports upstream blockers without an action state', () => {
    const result = deriveStackLifecycle(layer({ blockers: ['checks:FAILURE'] }));
    expect(result).toEqual({
      state: 'upstream-blocked',
      actionable: false,
      blockers: ['checks:FAILURE'],
    });
  });

  it('reports up-to-date when the child sits on the parent head without blockers', () => {
    expect(deriveStackLifecycle(layer())).toEqual({
      state: 'up-to-date',
      actionable: false,
      blockers: [],
    });
  });

  it('never gives an action state to a closed child layer', () => {
    const merged = deriveStackLifecycle(layer({
      child: { state: 'MERGED', headRefName: 'feat/two', baseRefName: 'feat/one', headRefOid: SHA_B },
      parent: { state: 'MERGED', headRefName: 'feat/one', baseRefName: 'main', headRefOid: SHA_C },
    }));
    expect(merged).toMatchObject({ state: 'unknown', actionable: false });
    const closed = deriveStackLifecycle(layer({
      child: { state: 'CLOSED', headRefName: 'feat/two', baseRefName: 'feat/one', headRefOid: SHA_B },
      parent: { state: 'OPEN', headRefName: 'feat/one', baseRefName: 'main', headRefOid: SHA_C },
    }));
    expect(closed).toMatchObject({ state: 'unknown', actionable: false });
  });

  it('answers unknown when the parent PR was closed without merging', () => {
    expect(deriveStackLifecycle(layer({
      parent: { state: 'CLOSED', headRefName: 'feat/one', baseRefName: 'main', headRefOid: SHA_C },
    }))).toMatchObject({ state: 'unknown', actionable: false });
    expect(deriveStackLifecycle(layer({
      parent: { state: 'CLOSED', headRefName: 'feat/one', baseRefName: 'main', headRefOid: SHA_A },
    }))).toMatchObject({ state: 'unknown', actionable: false });
  });

  it('answers unknown when the parent layer is missing', () => {
    expect(deriveStackLifecycle(layer({ parent: null }))).toMatchObject({ state: 'unknown', actionable: false });
  });

  it('answers unknown for a missing or malformed commit identifier', () => {
    expect(deriveStackLifecycle(layer({ mergeBaseOid: null }))).toMatchObject({ state: 'unknown' });
    expect(deriveStackLifecycle(layer({ mergeBaseOid: 'not-a-sha' }))).toMatchObject({ state: 'unknown' });
  });

  it('keeps blockers visible in the unknown state', () => {
    const result = deriveStackLifecycle(layer({ mergeBaseOid: null, blockers: ['review:CHANGES_REQUESTED'] }));
    expect(result).toMatchObject({ state: 'unknown', blockers: ['review:CHANGES_REQUESTED'] });
  });
});

describe('stack sync text', () => {
  it('removes control characters from refs and titles', () => {
    expect(sanitizeStackText('feat/\u0007one\u001b[0m')).toBe('feat/one[0m');
  });

  it('caps text at 200 characters', () => {
    expect(sanitizeStackText('x'.repeat(300))).toHaveLength(200);
  });

  it('builds a prompt without control characters and without force-push authority', () => {
    const prompt = buildStackSyncPrompt({
      headRefName: 'feat/two\u0007',
      baseRefName: 'feat/one',
      parentHeadRefName: 'feat/one',
      title: 'Second layer',
      state: 'upstream-updated-stale',
    });
    expect(prompt.includes('\u0007')).toBe(false);
    expect(prompt).toContain('git status');
    expect(prompt).toContain('git fetch');
    expect(prompt.split('\n')).toContain('5. Report the new head SHA. Do not force-push without explicit approval.');
    const forcePushLines = prompt.split('\n').filter((line) => line.includes('force-push'));
    expect(forcePushLines).toEqual(['5. Report the new head SHA. Do not force-push without explicit approval.']);
  });

  it('strips control characters from every embedded field, not only the head ref', () => {
    const controls = '\u0007\u001b[31m\u007f';
    const prompt = buildStackSyncPrompt({
      headRefName: `feat/two${controls}`,
      baseRefName: `feat/one${controls}`,
      parentHeadRefName: `feat/one${controls}`,
      title: `Second${controls} layer`,
      state: 'upstream-updated-stale',
    });
    // Line breaks separate the prompt's steps; every other control character must be gone.
    expect(prompt).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
    expect(prompt).toContain('Layer title: Second[31m layer');
  });
});
