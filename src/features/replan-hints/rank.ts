/**
 * Ranks replanning candidates with replan hints, after the replan_hint_v0 ranking rule of loopx
 * (Apache-2.0, docs/product/foundations/reward-style-replanning.md, "Replanning Use").
 *
 * Candidates blocked by a user gate, a claim, or a scope are removed before any hint applies and are returned
 * apart from the ranking. A hint applies to a candidate whose title contains the hint topic. Each matching hint adds
 * its strength weight (low 1, medium 2, high 3) for prefer, and subtracts it for avoid. Losing candidates stay in the list.
 */

export type HintStrength = 'low' | 'medium' | 'high';

export interface RankHint {
  id: string;
  hint_kind: 'prefer' | 'avoid';
  strength: HintStrength;
  topic: string | null;
}

export interface RankCandidate {
  id: string;
  title: string;
  /** Set when a user gate, claim, or scope blocks the candidate; such a candidate is never ranked. */
  blockedBy?: string;
}

export interface HintReason {
  hint_id: string;
  hint_kind: 'prefer' | 'avoid';
  weight: number;
}

export interface RankedCandidate {
  id: string;
  title: string;
  score: number;
  reasons: HintReason[];
}

export interface RankResult {
  ranked: RankedCandidate[];
  blocked: RankCandidate[];
}

const STRENGTH_WEIGHT: Record<HintStrength, number> = { low: 1, medium: 2, high: 3 };

export function rankCandidates(candidates: readonly RankCandidate[], hints: readonly RankHint[]): RankResult {
  const blocked: RankCandidate[] = [];
  const ranked: RankedCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.blockedBy) {
      blocked.push(candidate);
      continue;
    }
    const title = candidate.title.toLowerCase();
    const reasons: HintReason[] = [];
    for (const hint of hints) {
      if (!hint.topic || !title.includes(hint.topic.toLowerCase())) continue;
      const magnitude = STRENGTH_WEIGHT[hint.strength];
      reasons.push({
        hint_id: hint.id,
        hint_kind: hint.hint_kind,
        weight: hint.hint_kind === 'prefer' ? magnitude : -magnitude,
      });
    }
    const score = reasons.reduce((sum, reason) => sum + reason.weight, 0);
    ranked.push({ id: candidate.id, title: candidate.title, score, reasons });
  }
  // Array.prototype.sort is stable: candidates with equal scores keep their input order.
  ranked.sort((a, b) => b.score - a.score);
  return { ranked, blocked };
}
