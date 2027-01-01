/**
 * What the recall hook may inject without a judge. Without OMC_MEMORY an approved item is a wiki page with `recall: true` and a
 * `recall_summary`, a claim with a `recall_summary`, a project directive or a project note. Under OMC_MEMORY=1 only a page of the
 * project or of the global library is approved, by the approval of this computer for its file (see below); a claim, a note and a
 * directive have no approval of their own yet, so they are left out.
 * Conflicted items, withdrawn or superseded pages, and anything past its valid_until or expiry, are left out. A keyword
 * hit on the raw wiki text is never an approval: it is a pointer, or, for a page with `recall: true`, a candidate for the
 * judge or the reranker (see recall.ts).
 *
 * Trust: without OMC_MEMORY a project directive or note is taken as stored in the project memory. The directive detector writes
 * each explicit pattern hit of a user message as a directive, so a one-off instruction can be recalled later. Without OMC_MEMORY a
 * page counts as approved by its `recall` flag and `recall_summary` alone. Under OMC_MEMORY=1 a page is approved only while the
 * approval of this computer names the sha256 of its file bytes (approvals.ts), the digest that memory_save and `omc memory approve`
 * store: a change to the file, or a recall flag set by hand, approves nothing. Changing either rule needs an owner decision, it is
 * not a default change.
 */

import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { listLiveClaims } from '../wiki/claims.js';
import { getWikiDir, hasActiveLifecycle, listPages, parseFrontmatter, readAllPages, type WikiRoot } from '../wiki/storage.js';
import { sha256Hex } from '../wiki/history.js';
import { foldText, publicMemoryItemId } from '../wiki/memory-index.js';
import { loadProjectMemory, readableMemoryPath } from '../project-memory/storage.js';
import { isDirectiveActive } from '../project-memory/directive-lifecycle.js';
import type { MemoryRankCandidate, MemoryRankKind } from '../wiki/memory-rank.js';
import type { WikiPage } from '../wiki/types.js';
import type { ProjectMemory, UserDirective } from '../project-memory/types.js';
import { ApprovalError, approvedHashesOf, type ApprovedHashes } from '../../features/memory/approvals.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { ProjectRegistryError } from '../../features/memory/projects.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { cpSlice } from './format.js';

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

/**
 * The candidate as memory-rank.ts reads it. A `global:` candidate is a page of the global library and belongs to no project;
 * every other candidate belongs to the project of its root.
 */
export function rankCandidateOf(candidate: Candidate, project: string): MemoryRankCandidate {
  const isGlobal = candidate.id.startsWith('global:');
  return {
    id: candidate.id,
    project: isGlobal ? null : project,
    scope: isGlobal ? 'global' : 'project',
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

/** Characters of the text of an approved page without a recall summary: one recalled line holds this many. */
const PAGE_TEXT_CHARS = 220;

/** A wiki page as its file holds it now: the page parsed from the file bytes, and the sha256 of those bytes. */
export interface WikiFile {
  filename: string;
  page: WikiPage;
  /** The digest approvals name: memory_save and `omc memory approve` store the sha256 of the whole file. */
  sha256: string;
}

/**
 * The readable pages of a wiki, each file read once. The page is parsed from the bytes that are hashed, so the digest names the
 * text the page has. A file that cannot be read or parsed is left out, as readPage leaves it out.
 */
export function wikiFilesOf(root: WikiRoot): WikiFile[] {
  const wikiDir = getWikiDir(root);
  const files: WikiFile[] = [];
  for (const filename of listPages(root)) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(wikiDir, filename));
    } catch {
      continue;
    }
    const parsed = parseFrontmatter(bytes.toString('utf-8'));
    if (parsed === null) continue;
    files.push({
      filename,
      page: { filename, frontmatter: parsed.frontmatter, content: parsed.content },
      sha256: sha256Hex(bytes),
    });
  }
  return files;
}

/** Whether a page may be shown once approved: its lifecycle is active, it is not conflicted, and its valid_until has not passed. */
export function servablePage(page: WikiPage, now: number): boolean {
  return hasActiveLifecycle(page) && !page.frontmatter.conflicted && !expired(page.frontmatter.valid_until, now);
}

/** The text an approved page offers: its recall summary, or else the start of its text. */
function approvedTextOf(page: WikiPage): string {
  const summary = page.frontmatter.recall_summary?.trim() ?? '';
  return summary !== '' ? summary : cpSlice(page.content.trim(), PAGE_TEXT_CHARS);
}

/** The name of a page without its .md extension, as its public id has it. */
function stemOf(filename: string): string {
  return filename.replace(/\.md$/, '');
}

const NO_APPROVALS: ApprovedHashes = { project: new Map<string, string>(), global: new Map<string, string>() };

// The approvals of this computer for one call. Approvals that cannot be read approve nothing, so the wiki pages wait for consent.
function approvedHashesOrNone(root: string): ApprovedHashes {
  try {
    return approvedHashesOf(root);
  } catch (error) {
    if (error instanceof ApprovalError || error instanceof ProjectRegistryError) return NO_APPROVALS;
    throw error;
  }
}

/**
 * The approved wiki pages of the project and of the global library as they are now, and how many servable pages still wait for
 * consent. This is the one consent filter of the session start and of the recall under OMC_MEMORY=1: a page is approved only while
 * the approval of this computer holds the sha256 of its current file. Its text is the recall summary, or the start of the page text.
 * The approvals are read once for the call. Unreadable approvals approve nothing, so every servable page waits. A global library that
 * cannot be read offers no pages; the project's pages are returned all the same.
 */
export function consentedPagesOf(root: string, now: number): { pages: Candidate[]; waiting: number } {
  const approved = approvedHashesOrNone(root);
  const pages: Candidate[] = [];
  let waiting = 0;
  const scan = (files: WikiFile[], hashes: ReadonlyMap<string, string>, scope: 'wiki' | 'global'): void => {
    for (const file of files) {
      if (!servablePage(file.page, now)) continue;
      if (hashes.get(file.filename) !== file.sha256) {
        waiting += 1;
        continue;
      }
      const text = approvedTextOf(file.page);
      if (text === '') continue;
      pages.push({
        id: `${scope}:${stemOf(file.filename)}`,
        kind: 'wiki',
        created: dayOf(Date.parse(file.page.frontmatter.created), now),
        title: file.page.frontmatter.title,
        text,
        sha256: sha256Of(text),
      });
    }
  };
  scan(wikiFilesOf(root), approved.project, 'wiki');
  try {
    scan(wikiFilesOf(globalWikiOf(root)), approved.global, 'global');
  } catch {
    // The library is optional for a start and a recall: a library that cannot be listed or read adds no pages.
  }
  return { pages, waiting };
}

/** A project directive with text, its public id, and the time it was written. */
export interface IdentifiedDirective {
  id: string;
  directive: UserDirective;
  writtenAt: number;
}

/** The modification time of the project memory file: the time an entry without a timestamp is taken to be written. */
export function memoryMtimeOf(root: string): number {
  return statSync(readableMemoryPath(root), { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
}

/**
 * The directives of the project memory that have text, each with the public id the memory index gives it. A correction is matched
 * to its directive by this id, so two directives with the same text stay apart. The ids are assigned before any filter, in the order
 * the memory holds the directives.
 */
export function identifiedDirectivesOf(root: string, memory: ProjectMemory | null): IdentifiedDirective[] {
  const seenIds = new Set<string>();
  const mtime = memoryMtimeOf(root);
  const out: IdentifiedDirective[] = [];
  (memory?.userDirectives ?? []).forEach((directive, index) => {
    if (typeof directive.directive !== 'string') return;
    const writtenAt = typeof directive.timestamp === 'number' ? directive.timestamp : mtime;
    out.push({ id: publicMemoryItemId(seenIds, 'directive', writtenAt, index), directive, writtenAt });
  });
  return out;
}

/**
 * The project's directives and manual notes as the memory holds them now. A directive is kept while it is active and not conflicted,
 * a note while it is not conflicted and not empty. They have no approval of their own, so nothing here gates them: the recall
 * leaves them out under OMC_MEMORY=1, and the session start shows them as before. A missing project memory file yields none.
 */
export async function projectRulesOf(root: string, now: number): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const add = (id: string, kind: MemoryRankKind, writtenAt: number, title: string, text: string): void => {
    out.push({ id, kind, created: dayOf(writtenAt, now), title, text, sha256: sha256Of(text) });
  };
  const memory = await loadProjectMemory(root);
  for (const { id, directive, writtenAt } of identifiedDirectivesOf(root, memory)) {
    if (directive.conflicted) continue;
    if (!isDirectiveActive(directive, now)) continue;
    add(id, 'directive', writtenAt, directive.directive, directive.directive);
  }
  const seenIds = new Set<string>();
  const mtime = memoryMtimeOf(root);
  const timestampOf = (timestamp: unknown): number => (typeof timestamp === 'number' ? timestamp : mtime);
  (memory?.customNotes ?? []).forEach((note, index) => {
    if (typeof note.content !== 'string') return;
    const id = publicMemoryItemId(seenIds, 'note', timestampOf(note.timestamp), index);
    if (note.conflicted || note.content.trim() === '') return;
    add(id, 'note', timestampOf(note.timestamp), '', note.content);
  });
  return out;
}

/**
 * Every approved item of the project as it is now. A missing project memory file yields no directives or notes. Under
 * OMC_MEMORY=1 only the wiki pages of the project or of the global library are approved, each when the approval of this computer
 * holds the sha256 of its current file; its text is the recall summary, or the start of the page text when there is none. Claims,
 * notes and directives are left out then, because they have no approval yet.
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

  const addPage = (id: string, page: WikiPage, text: string): void => {
    if (text !== '') add(id, 'wiki', Date.parse(page.frontmatter.created), page.frontmatter.title, text);
  };
  if (localApproval) {
    // A claim, a note and a directive have no approval of their own yet, so under OMC_MEMORY=1 none of them is shown.
    return consentedPagesOf(root, now).pages;
  }

  for (const page of readAllPages(root)) {
    const summary = page.frontmatter.recall_summary?.trim() ?? '';
    if (page.frontmatter.recall !== true || summary === '' || !servablePage(page, now)) continue;
    addPage(`wiki:${stemOf(page.filename)}`, page, summary);
  }

  for (const claim of listLiveClaims(root)) {
    const summary = claim.frontmatter.recall_summary?.trim() ?? '';
    if (summary === '') continue;
    if (expired(claim.frontmatter.valid_until, now) || expired(claim.frontmatter.expires_at, now)) continue;
    add(`claim:${claim.frontmatter.id}`, 'wiki', Date.parse(claim.frontmatter.recorded_at), '', summary);
  }

  out.push(...(await projectRulesOf(root, now)));
  return out;
}

// Words that say nothing about the topic; they never count as a match. Only question words, pronouns, articles, prepositions and
// auxiliaries belong here. They are compared folded, so a word typed without its diacritics is found too. Japanese and Chinese have
// no spaces between words, so they have no words here.
const STOP_WORDS = new Set([
  'jak', 'kiedy', 'czy', 'dla', 'nie', 'tak', 'się', 'ale', 'the', 'and', 'for', 'was', 'what', 'when',
  'how', 'that', 'this', 'with', 'from', 'why', 'did', 'are', 'have', 'has', 'you', 'our', 'we', 'use', 'used',
  // The words of a question about the past (PAST_QUESTION in gate.ts): they say nothing about the topic.
  'last', 'time', 'remember', 'decided', 'ostatnio', 'wcześniej', 'pamiętasz', 'ustaliliśmy', 'wybraliśmy', 'dlaczego',
  // The ranker (memory-rank.ts) counts a query word that no entry has against the entry, so the words of a question are dropped
  // before the search (see topicQueryOf).
  'jaki', 'jaka', 'jakie', 'jest', 'na', 'robimy', 'which', 'do',
  // German
  'wann', 'wie', 'warum', 'welche', 'welcher', 'welches', 'wir', 'ist', 'sind', 'haben', 'für', 'und', 'der', 'die', 'das',
  // Spanish and Portuguese
  'qué', 'cuál', 'cuándo', 'cómo', 'dónde', 'es', 'el', 'la', 'los', 'las', 'una', 'por', 'para', 'está', 'quando', 'qual', 'onde',
  // French
  'quand', 'quel', 'quelle', 'quels', 'quelles', 'pourquoi', 'est', 'le', 'les', 'des', 'une', 'nous', 'pour',
  // Turkish
  'ne', 'zaman', 'nasıl', 'nerede', 'hangi', 'neden', 'için', 'bir',
  // Russian
  'как', 'когда', 'что', 'какой', 'какая', 'какие', 'где', 'почему', 'это', 'для', 'мы', 'нас',
  // Arabic
  'ما', 'متى', 'كيف', 'هل', 'أين', 'لماذا', 'في', 'من', 'على',
  // Hindi
  'क्या', 'कब', 'कैसे', 'कहाँ', 'हम', 'है', 'का', 'की', 'के', 'में',
  // Korean
  '언제', '어떻게', '무엇', '왜', '어디',
].map(foldText));

/** A word: a letter or digit, then letters, marks and digits. Hindi, Thai and Tamil words keep their vowel signs and tone marks. */
const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;
/** A word in capitals is a name (DO, NA, ES), not a word of the question. */
const ACRONYM = /^\p{Lu}{2,}$/u;

function isStopWord(word: string): boolean {
  return STOP_WORDS.has(foldText(word));
}

/** Distinct words of at least 3 characters, lowercase, without stop words. */
export function wordsOf(text: string): Set<string> {
  const words = text.toLowerCase().match(WORD) ?? [];
  return new Set(words.filter(word => word.length >= 3 && !isStopWord(word)));
}

/**
 * The topic of a prompt: its words in order, without the stop words. Searches and the ranking use it, so the words of a question
 * do not take a share of the query weight. Punctuation is dropped. A prompt of stop words alone is its own topic.
 */
export function topicQueryOf(query: string): string {
  const topic = (query.match(WORD) ?? []).filter(word => ACRONYM.test(word) || !isStopWord(word)).join(' ');
  return topic === '' ? query : topic;
}

/** How many words of the query appear in the candidate's title or text. */
export function overlapScore(query: Set<string>, candidate: Candidate): number {
  const words = wordsOf(`${candidate.title} ${candidate.text}`);
  let score = 0;
  for (const word of query) if (words.has(word)) score += 1;
  return score;
}
