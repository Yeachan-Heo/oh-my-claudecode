/**
 * Merges memory search results from several groups into one ordered list. Pure: it reads no files, so the caller decides
 * which candidates are passed in, and only consented projects may appear in the other-project group.
 */

import type { WikiLifecycle, WikiOrigin } from '../../hooks/wiki/types.js';

/** Where a result sits in the search order. The groups are given in this order: own project first, then the rest. */
export type MemoryScope = 'project' | 'team' | 'global' | 'other-project' | 'session';

/**
 * The store a candidate was read from: a wiki page, a copy of another person's entry in the team folder (`team`), a Claude note or a
 * session. `branch` is set only for a wiki page read from the wiki of a branch.
 */
export type MemorySource = 'wiki' | 'team' | 'native' | 'session';

/** A wiki page is active, superseded or withdrawn. `replaced`: a Claude note replaced while its saved hash still matches. */
export type MemoryState = WikiLifecycle | 'replaced';

export interface MemoryCandidate {
  /** Identifier inside its store: the wiki file name, the team copy's file name, the native note file name or the session identifier */
  id: string;
  /** Project identifier; the same project in several checkouts has one identifier */
  project: string;
  source: MemorySource;
  /** Branch whose wiki holds the page; null for the main wiki and for the other stores */
  branch: string | null;
  title: string;
  /** Day of the decision, YYYY-MM-DD */
  date: string;
  origin: WikiOrigin | 'session';
  state: MemoryState;
  /** sha256 of the content; a candidate with the same content as a shown one is not shown again */
  sha256: string;
}

export interface MemoryGroup {
  scope: MemoryScope;
  /** Candidates in the order the caller ranked them */
  entries: readonly MemoryCandidate[];
}

export interface MemoryResult extends MemoryCandidate {
  scope: MemoryScope;
  /** Machine-readable tag that says where the result came from */
  label: string;
}

/** Most results from other projects, whatever the limit. */
export const MAX_OTHER_PROJECT_RESULTS = 2;

interface Candidate {
  groupIndex: number;
  scope: MemoryScope;
  entry: MemoryCandidate;
}

/**
 * Returns at most `limit` results in group order, then in the order of each group. Only active candidates are shown.
 * A decision or content that appears more than once is shown once. Copies are compared in priority order: a wiki page of
 * this project, its branches, the team or the global library first, then a Claude note of this project, then other
 * projects and sessions. Inside a tier the group order decides, then a wiki page beats a Claude note and the main wiki
 * beats a branch. A superseded or withdrawn copy hides the others but is never shown itself.
 */
export function mergeMemoryResults(groups: readonly MemoryGroup[], limit: number): MemoryResult[] {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError(`limit must be a non-negative integer, got ${limit}`);
  }

  const candidates: Candidate[] = [];
  groups.forEach((group, groupIndex) => {
    for (const entry of group.entries) candidates.push({ groupIndex, scope: group.scope, entry });
  });

  // Array.prototype.sort is stable, so candidates that tie keep the order the caller gave them.
  const byPriority = [...candidates].sort(
    (a, b) => tierOf(a) - tierOf(b) || a.groupIndex - b.groupIndex || rankOf(a.entry) - rankOf(b.entry),
  );

  // Every candidate takes part in the copy check, inactive ones included: a superseded or withdrawn decision
  // blocks its copies in other stores, but is never shown itself.
  const seenKeys = new Set<string>();
  const seenHashes = new Set<string>();
  const kept = new Set<Candidate>();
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
    if (active) kept.add(item);
  }

  const results: MemoryResult[] = [];
  for (const item of candidates) {
    if (!kept.has(item)) continue;
    if (results.length === limit) break;
    results.push({ ...item.entry, scope: item.scope, label: labelOf(item) });
  }
  return results;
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
