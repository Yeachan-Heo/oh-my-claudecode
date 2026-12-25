/**
 * What the recall hook may inject without a judge. An approved item is a wiki page with `recall: true` and a
 * `recall_summary`, a claim with a `recall_summary`, a project directive or a project note. Conflicted items,
 * withdrawn or superseded pages, and anything past its valid_until or expiry, are left out. A keyword hit on the raw
 * wiki text is never an approval: it is a pointer, or, for a page with `recall: true`, a candidate for the judge or the
 * reranker (see recall.ts).
 *
 * Trust: a project directive or note is taken as stored in the project memory. The directive detector writes each
 * explicit pattern hit of a user message as a directive, so a one-off instruction can be recalled later. A page or
 * claim counts as approved by its `recall` flag and `recall_summary` alone; whoever can write those fields decides
 * what is recalled. Changing this needs an owner decision, it is not a default change.
 */

import { createHash } from 'crypto';
import { listClaims } from '../wiki/claims.js';
import { hasActiveLifecycle, readAllPages } from '../wiki/storage.js';
import { loadProjectMemory } from '../project-memory/storage.js';
import { isDirectiveActive } from '../project-memory/directive-lifecycle.js';

export interface Candidate {
  /** Public id: wiki:<slug>, claim:<id>, directive:<timestamp> or note:<timestamp>. */
  id: string;
  title: string;
  /** The approved text that may be injected. */
  text: string;
  sha256: string;
}

export function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Whether a stated end of validity (valid_until, expires_at) has passed. An unreadable date does not expire an item. */
function expired(until: string | undefined, now: number): boolean {
  if (!until) return false;
  const end = Date.parse(until);
  return !Number.isNaN(end) && end <= now;
}

/** Every approved item of the project as it is now. A missing project memory file yields no directives or notes. */
export async function loadApprovedCandidates(root: string, now: number): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const usedIds = new Set<string>();
  // Two items can share a base id (directives detected in one message get the same timestamp): the later one gets #2, #3...
  const add = (base: string, title: string, text: string): void => {
    let id = base;
    for (let n = 2; usedIds.has(id); n += 1) id = `${base}#${n}`;
    usedIds.add(id);
    out.push({ id, title, text, sha256: sha256Of(text) });
  };

  for (const page of readAllPages(root)) {
    const fm = page.frontmatter;
    const summary = fm.recall_summary?.trim() ?? '';
    if (fm.recall !== true || summary === '' || !hasActiveLifecycle(page) || fm.conflicted) continue;
    if (expired(fm.valid_until, now)) continue;
    add(`wiki:${page.filename.replace(/\.md$/, '')}`, fm.title, summary);
  }

  for (const claim of listClaims(root)) {
    const summary = claim.frontmatter.recall_summary?.trim() ?? '';
    if (summary === '' || claim.frontmatter.lifecycle !== 'active') continue;
    if (expired(claim.frontmatter.valid_until, now) || expired(claim.frontmatter.expires_at, now)) continue;
    add(`claim:${claim.frontmatter.id}`, summary, summary);
  }

  const memory = await loadProjectMemory(root);
  for (const directive of memory?.userDirectives ?? []) {
    if (directive.conflicted) continue;
    if (!isDirectiveActive(directive, now)) continue;
    add(`directive:${directive.timestamp}`, directive.directive, directive.directive);
  }
  for (const note of memory?.customNotes ?? []) {
    if (note.conflicted || note.content.trim() === '') continue;
    add(`note:${note.timestamp}`, note.content, note.content);
  }
  return out;
}

// Words that say nothing about the topic; they never count as a match.
const STOP_WORDS = new Set([
  'jak', 'kiedy', 'czy', 'dla', 'nie', 'tak', 'się', 'ale', 'the', 'and', 'for', 'was', 'what', 'when',
  'how', 'that', 'this', 'with', 'from', 'why', 'did', 'are', 'have', 'has', 'you', 'our', 'we', 'use', 'used',
  // The words of a question about the past (PAST_QUESTION in gate.ts): they say nothing about the topic.
  'last', 'time', 'remember', 'decided', 'ostatnio', 'wcześniej', 'pamiętasz', 'ustaliliśmy', 'wybraliśmy', 'dlaczego',
]);

/** Distinct words of at least 3 letters or digits, lowercase, without stop words. */
export function wordsOf(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter(word => word.length >= 3 && !STOP_WORDS.has(word)));
}

/** How many words of the query appear in the candidate's title or text. */
export function overlapScore(query: Set<string>, candidate: Candidate): number {
  const words = wordsOf(`${candidate.title} ${candidate.text}`);
  let score = 0;
  for (const word of query) if (words.has(word)) score += 1;
  return score;
}
