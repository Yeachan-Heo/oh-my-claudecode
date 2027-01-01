/**
 * What the recall hook may inject without a judge. An approved item is a wiki page with `recall: true` and a
 * `recall_summary`, a claim with a `recall_summary`, a project directive or a project note. Conflicted items,
 * withdrawn or superseded pages, and anything past its valid_until or expiry, are left out. A keyword hit on the raw
 * wiki text is never an approval: it is a pointer, or, for a page with `recall: true`, a candidate for the judge or the
 * reranker (see recall.ts).
 *
 * Trust: a project directive or note is taken as stored in the project memory. The directive detector writes each
 * explicit pattern hit of a user message as a directive, so a one-off instruction can be recalled later. A page counts
 * as approved by its `recall` flag and `recall_summary` alone, except under OMC_MEMORY=1: then its summary also needs the
 * approval of this computer (approvals.ts), so a write to those fields alone injects nothing. A claim counts as approved
 * by its own flags alone. Changing either rule needs an owner decision, it is not a default change.
 */

import { createHash } from 'crypto';
import { statSync } from 'fs';
import { listLiveClaims } from '../wiki/claims.js';
import { hasActiveLifecycle, readAllPages } from '../wiki/storage.js';
import { publicMemoryItemId } from '../wiki/memory-index.js';
import { loadProjectMemory, readableMemoryPath } from '../project-memory/storage.js';
import { isDirectiveActive } from '../project-memory/directive-lifecycle.js';
import type { MemoryRankCandidate, MemoryRankKind } from '../wiki/memory-rank.js';
import { isApproved } from '../../features/memory/approvals.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';

export interface Candidate {
  /** Public id: wiki:<slug>, claim:<id>, directive:<timestamp> or note:<timestamp>. */
  id: string;
  /** The page title; empty for a claim or a note, whose text is all there is to match. */
  title: string;
  /** The approved text that may be injected. */
  text: string;
  sha256: string;
  /** How the ranker scores the item: a directive and a note have their own kind. */
  kind: MemoryRankKind;
  /** Day the item was written, YYYY-MM-DD (UTC). */
  created: string;
}

export function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The UTC day, YYYY-MM-DD, of an epoch time; `now` when the time is not a date. */
export function dayOf(time: number, now: number): string {
  const at = Number.isNaN(new Date(time).getTime()) ? now : time;
  return new Date(at).toISOString().slice(0, 10);
}

/** The candidate as memory-rank.ts reads it. Every candidate of the hook belongs to the project of its root. */
export function rankCandidateOf(candidate: Candidate, project: string): MemoryRankCandidate {
  return {
    id: candidate.id,
    project,
    scope: 'project',
    kind: candidate.kind,
    title: candidate.title,
    aliases: [],
    tags: [],
    body: candidate.text,
    created: candidate.created,
  };
}

/** Whether a stated end of validity (valid_until, expires_at) has passed. An unreadable date does not expire an item. */
function expired(until: string | undefined, now: number): boolean {
  if (!until) return false;
  const end = Date.parse(until);
  return !Number.isNaN(end) && end <= now;
}

/**
 * Every approved item of the project as it is now. A missing project memory file yields no directives or notes. Under
 * OMC_MEMORY=1 a wiki page is approved only when the approval of this computer holds its current recall_summary.
 */
export async function loadApprovedCandidates(
  root: string,
  now: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const localApproval = memorySwitch('memory', env);
  const add = (id: string, kind: MemoryRankKind, writtenAt: number, title: string, text: string): void => {
    out.push({ id, kind, created: dayOf(writtenAt, now), title, text, sha256: sha256Of(text) });
  };

  for (const page of readAllPages(root)) {
    const fm = page.frontmatter;
    const summary = fm.recall_summary?.trim() ?? '';
    if (fm.recall !== true || summary === '' || !hasActiveLifecycle(page) || fm.conflicted) continue;
    if (expired(fm.valid_until, now)) continue;
    // The approval names this exact text, so a changed summary is not approved until it is approved again.
    if (localApproval && !isApproved(root, page.filename, sha256Of(summary))) continue;
    add(`wiki:${page.filename.replace(/\.md$/, '')}`, 'wiki', Date.parse(fm.created), fm.title, summary);
  }

  for (const claim of listLiveClaims(root)) {
    const summary = claim.frontmatter.recall_summary?.trim() ?? '';
    if (summary === '') continue;
    if (expired(claim.frontmatter.valid_until, now) || expired(claim.frontmatter.expires_at, now)) continue;
    add(`claim:${claim.frontmatter.id}`, 'wiki', Date.parse(claim.frontmatter.recorded_at), '', summary);
  }

  const memory = await loadProjectMemory(root);
  const seenIds = new Set<string>();
  const mtime = statSync(readableMemoryPath(root), { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
  const timestampOf = (timestamp: unknown): number => (typeof timestamp === 'number' ? timestamp : mtime);
  (memory?.userDirectives ?? []).forEach((directive, index) => {
    if (typeof directive.directive !== 'string') return;
    // The id is assigned for every entry, before the filters, so it matches the memory index.
    const id = publicMemoryItemId(seenIds, 'directive', timestampOf(directive.timestamp), index);
    if (directive.conflicted) return;
    if (!isDirectiveActive(directive, now)) return;
    add(id, 'directive', timestampOf(directive.timestamp), directive.directive, directive.directive);
  });
  (memory?.customNotes ?? []).forEach((note, index) => {
    if (typeof note.content !== 'string') return;
    const id = publicMemoryItemId(seenIds, 'note', timestampOf(note.timestamp), index);
    if (note.conflicted || note.content.trim() === '') return;
    add(id, 'note', timestampOf(note.timestamp), '', note.content);
  });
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
