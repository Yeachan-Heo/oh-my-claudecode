/**
 * Merges memory results from several groups into one ordered list. Pure: it reads no files and calls no ranking, so the caller
 * passes in each candidate's score from memory-rank.ts and decides which candidates are read at all. Only consented projects
 * may appear in the other-project group.
 */

import type { WikiLifecycle, WikiOrigin } from '../../hooks/wiki/types.js';

/** Where a result sits in the search order. The order of the groups in the input does not change the result. */
export type MemoryScope = 'project' | 'team' | 'global' | 'other-project' | 'session';

/**
 * The store a candidate was read from: a wiki page, a copy of another person's entry in the team folder (`team`), a Claude note or a
 * session. `branch` is set only for a wiki page read from the wiki of a branch.
 */
export type MemorySource = 'wiki' | 'team' | 'native' | 'session';

/**
 * A wiki page is active, superseded or withdrawn. `replaced`: a Claude note replaced while its saved hash still matches. `unknown`: a
 * wiki page whose lifecycle value this version does not know; it is never active.
 */
export type MemoryState = WikiLifecycle | 'replaced' | 'unknown';

export interface MemoryCandidate {
  /** Identifier inside its store: the wiki file name, the team copy's file name, the native note file name or the session identifier */
  id: string;
  /** Project identifier; the same project in several checkouts has one identifier */
  project: string;
  source: MemorySource;
  /** Branch whose wiki holds the page; null for the main wiki and for the other stores */
  branch: string | null;
  title: string;
  /** Day the decision starts, YYYY-MM-DD; empty when it is not known */
  date: string;
  origin: WikiOrigin | 'session';
  state: MemoryState;
  /** sha256 of the content; a candidate with the same content as a shown one is not shown again */
  sha256: string;
  /**
   * Order score: memory-rank.ts's score with the origin weight. Set for a candidate the ranking admitted; a candidate without one
   * orders as 0.
   */
  score?: number;
  /** Whether query words admitted the candidate, not its similarity alone. Absent counts as admitted by words. */
  byWords?: boolean;
  /** Whether the owner approved this exact text on this computer. Absent or null for a store that takes no approval. */
  approved?: boolean | null;
}

export interface MemoryGroup {
  scope: MemoryScope;
  /** Candidates that take part in the copy check; the ones in a state other than active only hide their copies */
  entries: readonly MemoryCandidate[];
}

export interface MemoryResult extends MemoryCandidate {
  scope: MemoryScope;
  /** Machine-readable tag that says where the result came from */
  label: string;
}

/** Most results from other projects, whatever the limit. */
export const MAX_OTHER_PROJECT_RESULTS = 2;
/**
 * A result whose score is at least this share of the best score left forms one window with it; a window is ordered newest first.
 * Starting value; the measurement sets it.
 */
export const WINDOW_SHARE = 0.85;
/** The score factor of a result from this project. Starting value; the measurement sets it. */
export const PROJECT_ADVANTAGE = 1.05;

/** The order of the scopes, used to break every tie: the same order whatever the order of the groups. */
const SCOPE_ORDER: readonly MemoryScope[] = ['project', 'team', 'global', 'other-project', 'session'];

interface Candidate {
  scope: MemoryScope;
  entry: MemoryCandidate;
}

/**
 * Returns at most `limit` results. Copies are checked in priority order: a wiki page of this project, its branches, the team or the
 * global library first, then a Claude note of this project, then other projects and sessions; the copy that comes first is kept, and
 * a decision or content that appears more than once is shown once. A superseded or withdrawn copy hides the others but is never shown
 * itself. The shown results are ordered as windows: the best score left and every score from WINDOW_SHARE of it form one window,
 * newest day first inside it. Results that words admitted come before results that only the similarity admitted, and results from
 * other projects or sessions come last.
 */
export function mergeMemoryResults(groups: readonly MemoryGroup[], limit: number): MemoryResult[] {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError(`limit must be a non-negative integer, got ${limit}`);
  }

  const candidates: Candidate[] = groups.flatMap((group) => group.entries.map((entry) => ({ scope: group.scope, entry })));

  // Every candidate takes part in the copy check, inactive ones included: a superseded or withdrawn decision
  // blocks its copies in other stores, but is never shown itself.
  const byPriority = [...candidates].sort(
    (a, b) => tierOf(a) - tierOf(b) || scopeRank(a.scope) - scopeRank(b.scope) || rankOf(a.entry) - rankOf(b.entry) || orderScore(b) - orderScore(a) || tieBreak(a, b),
  );
  const seenKeys = new Set<string>();
  const seenHashes = new Set<string>();
  const shown: Candidate[] = [];
  let otherProjectCount = 0;
  for (const item of byPriority) {
    // The key names the store, so a Claude note, a wiki page and a team copy with the same file name are not taken for one decision.
    const key = [item.entry.project, item.entry.source, item.entry.id].join('\0');
    if (seenKeys.has(key) || seenHashes.has(item.entry.sha256)) continue;
    const active = item.entry.state === 'active';
    if (active && item.scope === 'other-project') {
      if (otherProjectCount === MAX_OTHER_PROJECT_RESULTS) continue;
      otherProjectCount += 1;
    }
    seenKeys.add(key);
    seenHashes.add(item.entry.sha256);
    if (active) shown.push(item);
  }

  const ordered = [0, 1, 2, 3].flatMap((bucket) => windowsOf(shown.filter((item) => bucketOf(item) === bucket)));
  return ordered.slice(0, limit).map(({ scope, entry }) => ({ ...entry, scope, label: labelOf({ scope, entry }) }));
}

/**
 * The order class of a shown result, lower first: found by words of this search, found by the similarity alone, another project, a
 * session.
 */
function bucketOf({ scope, entry }: Candidate): number {
  if (scope === 'other-project') return 2;
  if (scope === 'session') return 3;
  return entry.byWords === false ? 1 : 0;
}

/** The score a result is ordered by: its score, with the small advantage of this project. */
function orderScore({ scope, entry }: Candidate): number {
  const score = entry.score ?? 0;
  return scope === 'project' ? score * PROJECT_ADVANTAGE : score;
}

/**
 * Orders results in windows. The best score left and every score at least WINDOW_SHARE of it form the next window; inside a window the
 * newest day comes first, then the higher score, then the tie-break. Every comparison is total, so the order depends on the results only.
 */
function windowsOf(items: readonly Candidate[]): Candidate[] {
  const pool = [...items].sort((a, b) => orderScore(b) - orderScore(a) || tieBreak(a, b));
  const ordered: Candidate[] = [];
  while (pool.length > 0) {
    const floor = orderScore(pool[0]) * WINDOW_SHARE;
    let end = 1;
    while (end < pool.length && orderScore(pool[end]) >= floor) end += 1;
    const window = pool.splice(0, end);
    window.sort((a, b) => compareText(b.entry.date, a.entry.date) || orderScore(b) - orderScore(a) || tieBreak(a, b));
    ordered.push(...window);
  }
  return ordered;
}

/** A stable order of two candidates that no other field of the input can change: scope, project, source, identifier, branch, content. */
function tieBreak(a: Candidate, b: Candidate): number {
  return (
    scopeRank(a.scope) - scopeRank(b.scope) ||
    compareText(a.entry.project, b.entry.project) ||
    compareText(a.entry.source, b.entry.source) ||
    compareText(a.entry.id, b.entry.id) ||
    compareText(a.entry.branch ?? '', b.entry.branch ?? '') ||
    compareText(a.entry.sha256, b.entry.sha256)
  );
}

function scopeRank(scope: MemoryScope): number {
  return SCOPE_ORDER.indexOf(scope);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Lower wins within a tier and group: a wiki page or a team copy before a Claude note, the main wiki before a branch.
function rankOf(entry: MemoryCandidate): number {
  if (entry.source === 'native') return 2;
  return entry.branch === null ? 0 : 1;
}

// Lower wins between copies of one decision: wiki pages of this project, its branches, the team and the global
// library first, then a Claude note of this project, then other projects and sessions.
function tierOf({ scope, entry }: Candidate): number {
  if (scope === 'other-project' || scope === 'session') return 2;
  return entry.source === 'native' ? 1 : 0;
}

function labelOf({ scope, entry }: Candidate): string {
  switch (scope) {
    case 'project':
      if (entry.source === 'native') return 'claude-notes';
      return entry.branch === null ? 'project' : `branch:${entry.branch}`;
    case 'team':
      return 'team';
    case 'global':
      return 'global';
    case 'other-project':
      return `project:${entry.project}`;
    case 'session':
      return 'session';
  }
}
