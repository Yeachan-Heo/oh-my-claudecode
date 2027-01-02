/**
 * What the recall hook may inject without a judge. Without OMC_MEMORY an approved item is a wiki page with `recall: true` and a
 * `recall_summary`, a claim with a `recall_summary`, a project directive or a project note. Under OMC_MEMORY=1 an item is approved only
 * while the approval of this computer holds its sha256 (approvable.ts): a page of the project or of the global library by the sha256
 * of its file, a claim, a note or a directive of the project by the sha256 of the text shown.
 * Conflicted items, withdrawn or superseded pages, and anything past its valid_until or expiry, are left out; under OMC_MEMORY=1 so is a page
 * whose mirrored file is missing (see mirrorMissing). A keyword
 * hit on the raw wiki text is never an approval: it is a pointer, or, for a page with `recall: true`, a candidate for the
 * judge or the reranker (see recall.ts).
 *
 * Trust: without OMC_MEMORY a project directive or note is taken as stored in the project memory. The directive detector writes
 * each explicit pattern hit of a user message as a directive, so a one-off instruction can be recalled later. Without OMC_MEMORY a
 * page counts as approved by its `recall` flag and `recall_summary` alone. Under OMC_MEMORY=1 a page is approved only while the
 * approval of this computer names the sha256 of its file bytes (approvals.ts), the digest that memory_save and `omc memory approve`
 * store: a change to the file, or a recall flag set by hand, approves nothing. A note, a directive or a claim is approved only while
 * the approval names the sha256 of the text shown, so an edit to that text approves nothing. A learned note of a learner category (runtime,
 * dependency, env) is shown without approval, as an automatic entry. Changing either rule needs an owner decision, it is not a default change.
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { listLiveClaims, type Claim } from '../wiki/claims.js';
import {
  getWikiDir, type GlobalWiki, hasActiveLifecycle, listPages, parseFrontmatter, projectOfWiki, readAllPages, type WikiRoot,
} from '../wiki/storage.js';
import { sha256Hex } from '../wiki/history.js';
import { globalWikiDir, publicMemoryItemId } from '../wiki/memory-index.js';
import { getMemoryPath, loadProjectMemory, readableMemoryPath } from '../project-memory/storage.js';
import { isDirectiveActive } from '../project-memory/directive-lifecycle.js';
import { isStopWord, type MemoryRankCandidate, type MemoryRankKind } from '../wiki/memory-rank.js';
import type { WikiPage } from '../wiki/types.js';
import { isServedByPage, type CustomNote, type ProjectMemory, type UserDirective } from '../project-memory/types.js';
import {
  ApprovalError, approvedHashesOf, approvedHashesUnder, GLOBAL_STORAGE_KEY, type ApprovedHashes,
} from '../../features/memory/approvals.js';
import { approvableOf, type Approvable } from '../../features/memory/approvable.js';
import { mirrorOf, mirrorPresence } from '../../features/memory/source-presence.js';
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
  /** An automatic entry is shown with AUTOMATIC_LABEL (see shownTextOf); the label is neither in the text nor in the match. */
  automatic?: boolean;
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
export function rankCandidateOf(candidate: Candidate, project: string | null): MemoryRankCandidate {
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

// The approvals of this computer for one call, or null when they cannot be read. A null root, a directory in no project, reads the library's alone.
function approvalsOrNull(root: string | null): ApprovedHashes | null {
  try {
    return root === null ? libraryApprovals() : approvedHashesOf(root);
  } catch (error) {
    if (error instanceof ApprovalError || error instanceof ProjectRegistryError) return null;
    throw error;
  }
}

/** The approvals of the global library alone: a library entry belongs to no project, so no project approval is read. */
function libraryApprovals(): ApprovedHashes {
  return { project: new Map<string, string>(), global: approvedHashesUnder(GLOBAL_STORAGE_KEY) };
}

// The approvals of this computer for one call. Approvals that cannot be read approve nothing, so the wiki pages wait for consent.
function approvedHashesOrNone(root: string | null): ApprovedHashes {
  return approvalsOrNull(root) ?? NO_APPROVALS;
}

/**
 * The approved wiki pages of the project and of the global library as they are now, and how many servable pages still wait for
 * consent. This is the one consent filter of the session start and of the recall under OMC_MEMORY=1: a page is approved only while
 * the approval of this computer holds the sha256 of its current file. Its text is the recall summary, or the start of the page text.
 * The approvals are read once for the call. Unreadable approvals approve nothing, so every servable page waits. A global library that
 * cannot be read offers no pages; the project's pages are returned all the same.
 */
export function consentedPagesOf(root: string | null, now: number): { pages: Candidate[]; waiting: number } {
  return consentedPagesWith(root, now, approvedHashesOrNone(root));
}

/**
 * An item the recall shows once approved, as it is now: the fields the review lists, and the approvable that consent names. Consent is
 * not checked here: eligibleItemsOf lists these, and the recall checks the approval of each one.
 */
export interface EligibleItem {
  readonly scope: 'project' | 'global';
  readonly title: string;
  readonly text: string;
  readonly approvable: Approvable;
}

/** An eligible item with what the recall ranks and records it by. `sha256` is the digest of the text the recall shows. */
interface Eligible extends EligibleItem {
  readonly id: string;
  readonly kind: MemoryRankKind;
  readonly created: string;
  readonly sha256: string;
  /** A learned note of a learner category: shown without approval. */
  readonly automatic: boolean;
}

/**
 * Whether the file a page mirrors is missing. Only a missing file hides a page: a file OMC cannot read, or a path it does not check, is
 * not taken for a deleted one. A page without a mirror is not read from disk, and the check runs only under OMC_MEMORY=1.
 */
function mirrorMissing(page: WikiPage, dir: string | null): boolean {
  const file = mirrorOf(page.frontmatter.sources);
  if (file === undefined || !memorySwitch('memory')) return false;
  return mirrorPresence(file, dir).state === 'missing';
}

/**
 * The pages the recall may show, before consent: servable, with text, and not mirroring a missing file. Both the project and the library are
 * read, once each. A null root (a directory in no project) reads the library alone, and has no project directory to check a mirror against.
 */
function eligiblePagesOf(root: string | null, now: number): Eligible[] {
  const out: Eligible[] = [];
  const add = (files: WikiFile[], scope: 'project' | 'global', prefix: 'wiki' | 'global', dir: string | null): void => {
    for (const file of files) {
      if (!servablePage(file.page, now)) continue;
      const text = approvedTextOf(file.page);
      if (text === '' || mirrorMissing(file.page, dir)) continue;
      out.push({
        scope,
        id: `${prefix}:${stemOf(file.filename)}`,
        kind: 'wiki',
        created: dayOf(Date.parse(file.page.frontmatter.created), now),
        title: file.page.frontmatter.title,
        text,
        sha256: sha256Of(text),
        automatic: false,
        approvable: approvableOf({ kind: 'page', filename: file.filename, fileSha256: file.sha256 }),
      });
    }
  };
  if (root !== null) add(wikiFilesOf(root), 'project', 'wiki', root);
  try {
    // The library folder itself belongs to no project, so a null root reads it with project null.
    const library: GlobalWiki = root === null ? { wikiDir: globalWikiDir(), project: null } : globalWikiOf(root);
    add(wikiFilesOf(library), 'global', 'global', projectOfWiki(library));
  } catch {
    // The library is optional for a start and a recall: a library that cannot be listed or read adds no pages.
  }
  return out;
}

/** Whether the approvals of this computer hold the item at its current sha256. */
function approvedOf(item: Eligible, approved: ApprovedHashes): boolean {
  const hashes = item.scope === 'global' ? approved.global : approved.project;
  return hashes.get(item.approvable.entryId) === item.approvable.sha256;
}

function candidateOf(item: Eligible): Candidate {
  return {
    id: item.id,
    title: item.title,
    text: item.text,
    sha256: item.sha256,
    kind: item.kind,
    created: item.created,
    automatic: item.automatic,
  };
}

// consentedPagesOf for approvals the caller has read, so a call that also reads other items reads the approvals once.
function consentedPagesWith(root: string | null, now: number, approved: ApprovedHashes): { pages: Candidate[]; waiting: number } {
  const pages: Candidate[] = [];
  let waiting = 0;
  for (const item of eligiblePagesOf(root, now)) {
    if (!approvedOf(item, approved)) {
      waiting += 1;
      continue;
    }
    pages.push(candidateOf(item));
  }
  return { pages, waiting };
}

/**
 * What one session start shows and counts, from one read: the project memory, the approvals of this computer and the wiki pages are each
 * read once, and the approved items and the count of the waiting ones are both taken from that read. Pages are approved by consent at
 * their file sha256, records at the sha256 of the text shown; an automatic note is shown without approval and is not counted.
 */
export interface StartReading {
  /** The project memory file, read once; null when it is missing or cannot be read. */
  readonly memory: ProjectMemory | null;
  /** The approvals of this computer, read once; null when they cannot be read, so nothing is approved. */
  readonly approvals: ApprovedHashes | null;
  /** The approved wiki pages of the project and of the global library. */
  readonly pages: Candidate[];
  /** The approved claims, directives and notes of the project, and the automatic notes, by public id. */
  readonly records: ReadonlyMap<string, Candidate>;
  /** The items of every kind that wait for approval. */
  readonly waiting: number;
}

/** Reads what a session start shows and counts, once. See StartReading. */
export async function startReadingOf(root: string, now: number): Promise<StartReading> {
  const memory = await loadProjectMemory(root);
  // A memory file that is there but reads as nothing is unreadable or damaged. The start fails on it, so it shows its unavailable
  // notice rather than an empty memory. The recall reads through other functions and keeps its behaviour.
  if (memory === null && existsSync(getMemoryPath(root))) throw new Error('the project memory file cannot be read');
  const approvals = approvalsOrNull(root);
  const granted = approvals ?? NO_APPROVALS;
  const pages: Candidate[] = [];
  const records = new Map<string, Candidate>();
  let waiting = 0;
  for (const item of eligiblePagesOf(root, now)) {
    if (approvedOf(item, granted)) pages.push(candidateOf(item));
    else waiting += 1;
  }
  for (const item of eligibleRecordsOf(root, now, memory)) {
    if (item.automatic || approvedOf(item, granted)) records.set(item.id, candidateOf(item));
    else waiting += 1;
  }
  return { memory, approvals, pages, records, waiting };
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

/** A project note with text, its public id, and the time it was written. */
export interface IdentifiedNote {
  id: string;
  note: CustomNote;
  writtenAt: number;
}

/**
 * The notes of the project memory that have text, each with the public id the memory index gives it. The ids are assigned before any
 * filter, in the order the memory holds the notes. A note without a timestamp is taken to be written at the memory file's time.
 */
export function identifiedNotesOf(root: string, memory: ProjectMemory | null): IdentifiedNote[] {
  const seenIds = new Set<string>();
  const mtime = memoryMtimeOf(root);
  const timestampOf = (timestamp: unknown): number => (typeof timestamp === 'number' ? timestamp : mtime);
  const out: IdentifiedNote[] = [];
  (memory?.customNotes ?? []).forEach((note, index) => {
    if (typeof note.content !== 'string') return;
    const writtenAt = timestampOf(note.timestamp);
    out.push({ id: publicMemoryItemId(seenIds, 'note', writtenAt, index), note, writtenAt });
  });
  return out;
}

/**
 * The project's directives and manual notes as the memory holds them now. A directive is kept while it is active and not conflicted,
 * a note while it is not conflicted and not empty. Nothing here is gated by approval. Without OMC_MEMORY=1 the recall takes them from here;
 * under OMC_MEMORY=1 only through consentedItemsOf. The session start ranks the same directives and notes (identifiedDirectivesOf and
 * identifiedNotesOf) and shows only those approved or on the not-reviewed list. A missing project memory file yields none.
 */
async function projectRulesOf(root: string, now: number): Promise<Candidate[]> {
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
  for (const { id, note, writtenAt } of identifiedNotesOf(root, memory)) {
    if (note.conflicted || note.content.trim() === '') continue;
    add(id, 'note', writtenAt, '', note.content);
  }
  return out;
}

/** Note categories the learner writes (learner.ts). A learned note in one of them is shown without approval, as an automatic entry. */
const LEARNED_CATEGORIES = new Set(['runtime', 'dependency', 'env']);

/** The label an automatic entry carries where it is shown: the session start and the recall use this same word. */
export const AUTOMATIC_LABEL = 'automatic';

/** The text an item shows in the recall: an automatic entry has its label in front of its text, which the match never sees. */
export function shownTextOf(item: { text: string; automatic?: boolean }): string {
  return item.automatic === true ? `${AUTOMATIC_LABEL}: ${item.text}` : item.text;
}

/** Whether a note is an automatic entry: a learned note of a learner category. Both the session start and the recall decide by this. */
export function isAutomaticNote(note: CustomNote): boolean {
  return note.source === 'learned' && LEARNED_CATEGORIES.has(note.category);
}

/**
 * The ids of the live claims that a live contradiction hides. A contradiction and the claim it annotates are a pair, the same pair
 * claim-lint reports; a contradiction whose target is withdrawn or superseded names no pair. Each side of the pair is taken to its
 * source: a confirmation (reaffirms) stands for the claim it confirms, up the chain. Every live claim of a source of the pair is hidden,
 * so a confirmation with its own summary does not reach the context while its claim is disputed.
 */
function disputedClaimIdsOf(live: Claim[]): Set<string> {
  const byId = new Map(live.map(claim => [claim.frontmatter.id, claim]));
  const sourceOf = (claim: Claim): string => {
    const target = claim.frontmatter.relation === 'reaffirms' && claim.frontmatter.annotates !== undefined
      ? byId.get(claim.frontmatter.annotates)
      : undefined;
    return target === undefined ? claim.frontmatter.id : sourceOf(target);
  };
  const sources = new Set<string>();
  for (const claim of live) {
    const target = claim.frontmatter.annotates === undefined ? undefined : byId.get(claim.frontmatter.annotates);
    if (claim.frontmatter.relation !== 'contradicts' || target === undefined) continue;
    sources.add(sourceOf(claim));
    sources.add(sourceOf(target));
  }
  return new Set(live.filter(claim => sources.has(sourceOf(claim))).map(claim => claim.frontmatter.id));
}

/**
 * The claims, directives and notes of the project as they are now, before consent. A claim is left out while it has no summary, is
 * expired, or is disputed (see disputedClaimIdsOf); a directive while it is conflicted or expired; a note while it is conflicted, empty,
 * or left out because it was moved to a wiki page (isServedByPage). An automatic note stays in the list, marked, because it is shown without approval.
 */
function eligibleRecordsOf(root: string, now: number, memory: ProjectMemory | null, env: NodeJS.ProcessEnv = process.env): Eligible[] {
  const out: Eligible[] = [];
  const live = listLiveClaims(root);
  const disputed = disputedClaimIdsOf(live);
  for (const claim of live) {
    const summary = claim.frontmatter.recall_summary?.trim() ?? '';
    if (summary === '' || disputed.has(claim.frontmatter.id)) continue;
    if (expired(claim.frontmatter.valid_until, now) || expired(claim.frontmatter.expires_at, now)) continue;
    out.push({
      scope: 'project',
      id: `claim:${claim.frontmatter.id}`,
      kind: 'wiki',
      created: dayOf(Date.parse(claim.frontmatter.recorded_at), now),
      title: '',
      text: summary,
      sha256: sha256Of(summary),
      automatic: false,
      approvable: approvableOf({ kind: 'claim', claim }),
    });
  }
  for (const { id, directive, writtenAt } of identifiedDirectivesOf(root, memory)) {
    if (directive.conflicted || !isDirectiveActive(directive, now)) continue;
    out.push({
      scope: 'project',
      id,
      kind: 'directive',
      created: dayOf(writtenAt, now),
      title: directive.directive,
      text: directive.directive,
      sha256: sha256Of(directive.directive),
      automatic: false,
      approvable: approvableOf({ kind: 'directive', directive }),
    });
  }
  for (const { id, note, writtenAt } of identifiedNotesOf(root, memory)) {
    if (note.conflicted || note.content.trim() === '' || isServedByPage(root, note, env)) continue;
    out.push({
      scope: 'project',
      id,
      kind: 'note',
      created: dayOf(writtenAt, now),
      title: '',
      text: note.content,
      sha256: sha256Of(note.content),
      automatic: isAutomaticNote(note),
      approvable: approvableOf({ kind: 'note', note }),
    });
  }
  return out;
}

/**
 * The claims, directives and notes of the project that the approvals of this computer hold, as they are now: the eligible items of
 * eligibleRecordsOf, each when the approvals hold the sha256 of its shown text. An automatic note is shown without approval.
 */
async function consentedItemsOf(root: string, now: number, approved: ApprovedHashes, env: NodeJS.ProcessEnv = process.env): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const item of eligibleRecordsOf(root, now, await loadProjectMemory(root), env)) {
    if (item.automatic || approvedOf(item, approved)) out.push(candidateOf(item));
  }
  return out;
}

/**
 * Every item the recall shows once approved, as it is now, without the consent check: the pages of the project and of the library, and
 * the claims, directives and manual notes of the project. Automatic notes are left out, because they are shown without approval. This is
 * the list `omc memory review` asks about.
 */
export async function eligibleItemsOf(root: string | null, now: number): Promise<EligibleItem[]> {
  const records = root === null ? [] : eligibleRecordsOf(root, now, await loadProjectMemory(root));
  return [...eligiblePagesOf(root, now), ...records].filter(item => !item.automatic);
}

/**
 * Every approved item of the project as it is now. A missing project memory file yields no directives or notes. Under OMC_MEMORY=1
 * only approved items are returned: the wiki pages of the project or of the global library, and the claims, notes and directives of the
 * project, each when the approval of this computer holds the sha256 of its current text. A page's text is the recall summary, or the
 * start of the page text when there is none. A null root (a directory in no project) yields only the approved library pages.
 */
export async function loadApprovedCandidates(
  root: string | null,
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
    const approved = approvedHashesOrNone(root);
    const { pages } = consentedPagesWith(root, now, approved);
    return [...pages, ...(root === null ? [] : await consentedItemsOf(root, now, approved, env))];
  }
  // Without OMC_MEMORY=1 a directory in no project has no memory to read.
  if (root === null) return [];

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

/** A word: a letter or digit, then letters, marks and digits. Hindi, Thai and Tamil words keep their vowel signs and tone marks. */
const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;
/** A word in capitals is a name (DO, NA, ES), not a word of the question. */
const ACRONYM = /^\p{Lu}{2,}$/u;
/** Thai, Lao, Khmer and Burmese write words without spaces: a run of them is split into words by the segmenter. */
const UNSPACED = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WORD_SEGMENTER = new Intl.Segmenter('und', { granularity: 'word' });

/** The words of a text as written, in order. A run of a script without spaces is split by the word segmenter. */
function wordPiecesOf(text: string): string[] {
  return (text.match(WORD) ?? []).flatMap(run => (UNSPACED.test(run)
    ? [...WORD_SEGMENTER.segment(run)].filter(part => part.isWordLike).map(part => part.segment)
    : [run]));
}

/**
 * Distinct words of at least 3 characters, lowercase, without stop words. An acronym is a name, so it counts even when its lowercase
 * form is a stop word (EST). `memory` is the memory switch (see isStopWord).
 */
export function wordsOf(text: string, memory: boolean = memorySwitch('memory')): Set<string> {
  const words = wordPiecesOf(text).flatMap(word => {
    const lower = word.toLowerCase();
    return lower.length >= 3 && (ACRONYM.test(word) || !isStopWord(lower, memory)) ? [lower] : [];
  });
  return new Set(words);
}

/**
 * The topic of a prompt: its words in order, without the stop words. Searches and the ranking use it, so the words of a question
 * do not take a share of the query weight. Punctuation is dropped. A prompt of stop words alone is its own topic.
 */
export function topicQueryOf(query: string, memory: boolean = memorySwitch('memory')): string {
  const topic = (query.match(WORD) ?? []).filter(word => ACRONYM.test(word) || !isStopWord(word, memory)).join(' ');
  return topic === '' ? query : topic;
}

/** How many words of the query appear in the candidate's title or text. */
export function overlapScore(query: Set<string>, candidate: Candidate, memory: boolean = memorySwitch('memory')): number {
  const words = wordsOf(`${candidate.title} ${candidate.text}`, memory);
  let score = 0;
  for (const word of query) if (words.has(word)) score += 1;
  return score;
}
