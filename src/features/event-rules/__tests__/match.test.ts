import { describe, expect, it } from 'vitest';
import { mismatch } from '../match.js';
import type { EventRule, RepoEvent } from '../types.js';

function rule(over: Partial<EventRule> = {}): EventRule {
  return {
    id: 'r1',
    name: 'ship-notes',
    repo: 'acme/shop',
    on: 'pr-merged',
    filter: {},
    prompt: 'Write release notes.',
    target: { kind: 'session', sessionId: 'sess-1' },
    maxRunsPerDay: 10,
    enabled: true,
    ...over,
  };
}

function event(over: Partial<RepoEvent> = {}): RepoEvent {
  return {
    key: 'pr:12:merged:2026-12-30T13:00:00Z',
    kind: 'pr-merged',
    number: 12,
    title: 'Fix parser',
    url: 'https://github.com/acme/shop/pull/12',
    author: 'alice',
    labels: ['Ready'],
    branch: 'main',
    sha: 'abc123',
    at: '2026-12-30T13:00:00Z',
    ...over,
  };
}

describe('mismatch', () => {
  it('matches when the rule has no filter and the kind is the same', () => {
    expect(mismatch(rule(), event())).toBeNull();
  });

  it('names the kind when the event is another kind', () => {
    expect(mismatch(rule({ on: 'ci-passed' }), event({ kind: 'ci-failed' }))).toBe('event is ci-failed, not ci-passed');
  });

  it('matches the PR number exactly and names both numbers', () => {
    expect(mismatch(rule({ filter: { pr: 12 } }), event())).toBeNull();
    expect(mismatch(rule({ filter: { pr: 12 } }), event({ number: 13, title: 'Other' }))).toBe('PR is #13, not #12');
    expect(mismatch(rule({ filter: { pr: 12 } }), event({ number: null }))).toBe('PR is none, not #12');
  });

  it('matches the author without regard to case', () => {
    expect(mismatch(rule({ filter: { author: 'ALICE' } }), event())).toBeNull();
    expect(mismatch(rule({ filter: { author: 'alice' } }), event({ author: 'bob' }))).toBe('author is bob, not alice');
    expect(mismatch(rule({ filter: { author: 'alice' } }), event({ author: null }))).toBe('author is none, not alice');
  });

  it('matches a label without regard to case, and names the labels when none match', () => {
    expect(mismatch(rule({ filter: { label: 'ready' } }), event())).toBeNull();
    expect(mismatch(rule({ filter: { label: 'bug' } }), event())).toBe('no label bug on the event (labels: Ready)');
    expect(mismatch(rule({ filter: { label: 'bug' } }), event({ labels: [] }))).toBe('no label bug on the event (labels: none)');
  });

  it('matches the branch exactly, with case', () => {
    expect(mismatch(rule({ filter: { branch: 'main' } }), event())).toBeNull();
    expect(mismatch(rule({ filter: { branch: 'Main' } }), event())).toBe('branch is main, not Main');
    expect(mismatch(rule({ filter: { branch: 'dev' } }), event())).toBe('branch is main, not dev');
    expect(mismatch(rule({ filter: { branch: 'dev' } }), event({ branch: null }))).toBe('branch is none, not dev');
  });

  it('matches a title fragment without regard to case', () => {
    expect(mismatch(rule({ filter: { title: 'PARSER' } }), event())).toBeNull();
    expect(mismatch(rule({ filter: { title: 'merge' } }), event())).toBe('title does not contain merge');
  });

  it('names the first failing check', () => {
    expect(mismatch(rule({ filter: { pr: 12, author: 'alice' } }), event({ number: 13, author: 'bob' }))).toBe(
      'PR is #13, not #12',
    );
  });
});
