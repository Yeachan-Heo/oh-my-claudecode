import { describe, expect, it } from 'vitest';
import { rankCandidates } from '../rank.js';

const hints = [
  { id: 'h-prefer', hint_kind: 'prefer' as const, strength: 'medium' as const, topic: 'outcome evidence' },
  { id: 'h-avoid', hint_kind: 'avoid' as const, strength: 'medium' as const, topic: 'docs-only' },
];

describe('rankCandidates', () => {
  it('ranks the preferred candidate first, keeps the other one with its hint reason, and keeps a gated candidate out', () => {
    const result = rankCandidates([
      { id: 'A', title: 'docs-only status propagation' },
      { id: 'B', title: 'validated outcome evidence' },
      { id: 'C', title: 'outcome evidence for the release', blockedBy: 'user_gate' },
    ], hints);

    expect(result.ranked.map((candidate) => candidate.id)).toEqual(['B', 'A']);
    expect(result.ranked[0]).toMatchObject({ id: 'B', score: 2 });
    expect(result.ranked[0].reasons.map((reason) => reason.hint_id)).toEqual(['h-prefer']);
    expect(result.ranked[1]).toMatchObject({ id: 'A', score: -2 });
    expect(result.ranked[1].reasons.map((reason) => reason.hint_id)).toEqual(['h-avoid']);
    expect(result.blocked.map((candidate) => candidate.id)).toEqual(['C']);
  });

  it('keeps the input order when the scores are equal', () => {
    const result = rankCandidates([
      { id: 'X', title: 'first unrelated task' },
      { id: 'Y', title: 'second unrelated task' },
    ], hints);

    expect(result.ranked.map((candidate) => candidate.id)).toEqual(['X', 'Y']);
    expect(result.ranked.every((candidate) => candidate.reasons.length === 0)).toBe(true);
    expect(result.blocked).toEqual([]);
  });

  it('weighs low, medium and high strengths as 1, 2 and 3', () => {
    const result = rankCandidates([
      { id: 'L', title: 'low topic item' },
      { id: 'H', title: 'high topic item' },
    ], [
      { id: 'h-low', hint_kind: 'prefer', strength: 'low', topic: 'low topic' },
      { id: 'h-high', hint_kind: 'prefer', strength: 'high', topic: 'high topic' },
    ]);

    expect(result.ranked.map((candidate) => [candidate.id, candidate.score])).toEqual([['H', 3], ['L', 1]]);
  });
});
