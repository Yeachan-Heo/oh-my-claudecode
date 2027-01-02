/**
 * Search of the memory of other projects. Only projects whose consent is set in the registry are read, and only their wiki pages, and
 * the Claude Code notes of the notes folders the user allowed (memory projects allow). The notes folder of the home directory is the
 * library's: its notes are returned apart, in `library`, and are not limited with the other projects.
 * Each live checkout is searched through its index with readOnly and localOnly: nothing is built, refreshed or sent. Without an
 * index (no SQLite engine) the active pages of the checkout are ranked from their files with the same word ranking. A project
 * without consent is never opened, and neither is a checkout that no longer exists, is refused, or has a refused memory location:
 * its index and its pages stay untouched. The result is one group in the shape mergeMemoryResults takes, with the text of each
 * result and whether the owner of that project approved the page's text. Names and counts of other projects are visible only when
 * the user consented to them. A checkout left out for a refused memory location is named with its reason, and only for a consented project.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { nativeMemoryDir } from '../../../scripts/lib/native-memory-dir.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { sha256Hex } from '../../hooks/wiki/history.js';
import {
  foldText,
  type MemoryMatchMode,
  type MemoryWikiMatch,
  originWeight,
  searchMemoryWiki,
  tokensOf,
} from '../../hooks/wiki/memory-index.js';
import { type MemoryRankCandidate, rankMemory } from '../../hooks/wiki/memory-rank.js';
import { getWikiDir, isActivePage, parseFrontmatter, readAllPages } from '../../hooks/wiki/storage.js';
import type { WikiOrigin, WikiPage } from '../../hooks/wiki/types.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { ApprovalError, approvedHashesOf } from './approvals.js';
import { type MemoryCandidate, type MemoryGroup, MAX_OTHER_PROJECT_RESULTS } from './merge-results.js';
import { readNotesFolderEntries, type NativeMemoryEntry } from './native-source.js';
import {
  listNotesFolders,
  listProjects,
  type ProjectEntry,
  ProjectRegistryError,
  projectStorageKey,
  resolveProject,
} from './projects.js';

export interface OtherProjectsOptions {
  /** Directory of the current session. Its own project is left out here, because it is searched as the project's memory. */
  readonly currentDirectory: string;
  /** Clock of the search in epoch milliseconds. Default: now. */
  readonly now?: number;
  /** `all` keeps only the pages that hold every query word; `any` (default) keeps the matches of the index. */
  readonly mode?: MemoryMatchMode;
}

/** The text, the score and the tags of one result of the group. The tags are the entry's own, with its `type:<value>` tag among them. */
export interface OtherProjectHit {
  readonly text: string;
  readonly score: number;
  tags: string[];
}

/** A checkout of a consented project that was left out, and why. `name` is the project's name. */
export interface SkippedCheckout {
  readonly name: string;
  readonly reason: string;
}

export interface OtherProjectsSearch {
  /** Results of consented projects, at most MAX_OTHER_PROJECT_RESULTS together, in the shape mergeMemoryResults takes. */
  readonly group: MemoryGroup;
  /** Notes of the home directory's notes folder, when the user allowed it. Scope global: they belong to the library. */
  readonly library: MemoryGroup;
  /** True only when at least one consented project was searched. It carries no names and no counts. */
  readonly otherProjectsSearched: boolean;
  /** The text, score and tags of each result, by otherHitKey. */
  readonly hits: ReadonlyMap<string, OtherProjectHit>;
  /** Checkouts of consented projects left out because their memory location is refused. */
  readonly skipped: readonly SkippedCheckout[];
}

/** The key of a result of the group: its project identifier and its file name. */
export function otherHitKey(project: string, id: string): string {
  return `${project}\0${id}`;
}

interface Found {
  readonly candidate: MemoryCandidate;
  readonly hit: OtherProjectHit;
}

const DAY = /^\d{4}-\d{2}-\d{2}/;
const EPOCH_DAY = '1970-01-01';

/**
 * Searches the wiki pages of every consented project, except the project of `currentDirectory`, and the notes of every allowed notes
 * folder except that project's own. Nothing is searched when the query is blank, when the current directory cannot be identified, or
 * when the registry is damaged: a damaged registry grants no consent.
 */
export async function searchConsentedProjects(query: string, options: OtherProjectsOptions): Promise<OtherProjectsSearch> {
  if (query.trim() === '') return nothingSearched();

  const registry = readConsentScope(options.currentDirectory);
  if (registry === null) return nothingSearched();
  const { projects, currentKey } = registry;
  const mode = options.mode ?? 'any';
  const now = options.now ?? Date.now();

  const found: Found[] = [];
  const homeFound: Found[] = [];
  const skipped: SkippedCheckout[] = [];
  let otherProjectsSearched = false;
  for (const project of projects) {
    if (!project.consent || projectStorageKey(project) === currentKey) continue;
    for (const checkout of liveCheckouts(project)) {
      const refusal = locationRefusal(checkout);
      if (refusal !== null) {
        skipped.push({ name: project.name, reason: refusal });
        continue;
      }
      const search = await searchMemoryWiki(checkout, query, {
        kinds: ['wiki'],
        scopes: ['project'],
        mode,
        limit: MAX_OTHER_PROJECT_RESULTS,
        localOnly: true,
        readOnly: true,
        now: options.now,
      });
      otherProjectsSearched = true;
      // No index can be used, or the index holds no document: the checkout's pages are ranked from their files instead.
      const approved = approvedPagesOf(checkout);
      if (search === null || search.searched === 0) {
        found.push(...rankedPages(checkout, project, query, mode, now, approved));
        continue;
      }
      for (const match of search.matches) {
        const indexed = candidateOf(project, match, approved);
        if (indexed !== null) found.push(indexed);
      }
    }
  }

  const notes = consentedNotesOf(options.currentDirectory);
  if (notes.some((read) => !read.home)) otherProjectsSearched = true;
  for (const { read, score } of rankedNotes(notes, query, now, mode)) {
    (read.home ? homeFound : found).push(noteFound(read, score));
  }

  found.sort((a, b) => b.hit.score - a.hit.score);
  homeFound.sort((a, b) => b.hit.score - a.hit.score);
  const hits = new Map<string, OtherProjectHit>();
  const entries = takeHits(found, MAX_OTHER_PROJECT_RESULTS, hits);
  const library = takeHits(homeFound, Number.POSITIVE_INFINITY, hits);
  return {
    group: { scope: 'other-project', entries },
    library: { scope: 'global', entries: library },
    otherProjectsSearched,
    hits,
    skipped,
  };
}

// The entries of the ordered candidates, at most `max`, each one once by its key; each kept entry's hit goes into `hits`.
function takeHits(found: readonly Found[], max: number, hits: Map<string, OtherProjectHit>): MemoryCandidate[] {
  const entries: MemoryCandidate[] = [];
  for (const { candidate, hit } of found) {
    if (entries.length === max) break;
    const key = otherHitKey(candidate.project, candidate.id);
    if (hits.has(key)) continue;
    hits.set(key, hit);
    entries.push(candidate);
  }
  return entries;
}

function nothingSearched(): OtherProjectsSearch {
  return {
    group: { scope: 'other-project', entries: [] },
    library: { scope: 'global', entries: [] },
    otherProjectsSearched: false,
    hits: new Map(),
    skipped: [],
  };
}

/** A note of a consented notes folder as read now. `home` is true for the notes folder of the home directory. */
interface NoteRead {
  readonly folder: string;
  readonly home: boolean;
  readonly note: NativeMemoryEntry;
}

// The notes of the notes folders the user allowed, read now. The folder of the current directory is left out: its notes are that
// project's own memory. Without memory switched on, nothing is read. A projects folder that cannot be read has no allowed folder.
function consentedNotesOf(currentDirectory: string): NoteRead[] {
  if (!memorySwitch('memory', process.env)) return [];
  const current = folderNameOf(nativeMemoryDir(currentDirectory, process.env));
  const home = folderNameOf(nativeMemoryDir(homedir(), process.env));
  let folders: ReturnType<typeof listNotesFolders>;
  try {
    folders = listNotesFolders();
  } catch (error) {
    if (error instanceof ProjectRegistryError) return [];
    throw error;
  }
  return folders
    .filter((folder) => folder.consent && folder.name !== current)
    .flatMap((folder): NoteRead[] => readNotesFolderEntries(folder.memoryDir).map((note) => ({
      folder: folder.name,
      home: folder.name === home,
      note,
    })));
}

// The name of the notes folder a Claude Code memory folder belongs to, or null.
function folderNameOf(memoryDir: string | null): string | null {
  return memoryDir === null ? null : basename(dirname(memoryDir));
}

// The notes that memory-rank.ts admits, with their score weighted by the origin of this project's own notes (inferred). A note of the home
// directory ranks as a library entry; any other note ranks as another project's entry. The rank is the same for every mode, except that
// `all` keeps only the notes that hold every query word.
function rankedNotes(
  reads: readonly NoteRead[],
  query: string,
  now: number,
  mode: MemoryMatchMode,
): Array<{ read: NoteRead; score: number }> {
  const ranks = reads.map((read): [MemoryRankCandidate, NoteRead] => [rankOfNote(read), read]);
  const readOf = new Map(ranks);
  const ranked = rankMemory(
    { text: query, project: '', today: new Date(now).toISOString().slice(0, 10) },
    ranks.map(([rank]) => rank),
  );
  return ranked.flatMap((hit): Array<{ read: NoteRead; score: number }> => {
    const read = readOf.get(hit.candidate);
    if (read === undefined) return [];
    if (mode === 'all' && !holdsEveryWord(`${read.note.title}. ${read.note.body}`, query)) return [];
    return [{ read, score: hit.score * originWeight('inferred') }];
  });
}

// The memory-rank.ts candidate of a note. Its id is unique across folders, so two notes with one file name are two candidates.
function rankOfNote({ folder, home, note }: NoteRead): MemoryRankCandidate {
  return {
    id: `${folder}\0${note.id}`,
    project: home ? null : folder,
    scope: home ? 'global' : 'project',
    kind: 'claude',
    title: note.title,
    aliases: [],
    tags: [],
    body: note.body,
    created: note.date,
  };
}

// A note as a candidate and its hit. The folder's owner allowed it as a whole, so its text counts as approved.
function noteFound({ folder, note }: NoteRead, score: number): Found {
  return {
    candidate: {
      id: note.id,
      project: folder,
      source: 'native',
      branch: null,
      title: note.title,
      date: note.date,
      origin: 'agent',
      state: 'active',
      sha256: sha256Hex(note.body),
      approved: true,
    },
    hit: { text: `${note.title}. ${note.body}`, score, tags: [] },
  };
}

// The registered projects, and the key of the current project (null when it is not registered). Null when the current directory
// is refused or the registry is damaged: then nothing may be searched.
function readConsentScope(currentDirectory: string): { projects: ProjectEntry[]; currentKey: string | null } | null {
  try {
    const current = resolveProject(currentDirectory);
    return {
      projects: listProjects(),
      currentKey: current === null ? null : projectStorageKey(current),
    };
  } catch (error) {
    if (error instanceof ProjectRegistryError) return null;
    throw error;
  }
}

// The reason OMC_MEMORY=1 refuses the memory location of a checkout, or null. A refused checkout has no wiki to read. Only that checkout is
// skipped: the others are still searched, and any other error still propagates. The gate is the one searchMemoryWiki applies.
function locationRefusal(checkout: string): string | null {
  if (!memorySwitch('memory', process.env)) return null;
  const location = resolveMemoryLocation(checkout, process.env);
  return location.ok ? null : location.reason;
}

// The pages this checkout's owner approved, by file name and the sha256 of the file. A store that cannot be read approves nothing, so
// every page of it is labelled not-approved.
function approvedPagesOf(checkout: string): ReadonlyMap<string, string> {
  try {
    return approvedHashesOf(checkout).project;
  } catch (error) {
    if (error instanceof ApprovalError) return new Map();
    throw error;
  }
}

// The checkouts of a consented project that are still that project. A missing checkout, or one refused as a copy, is skipped.
function liveCheckouts(project: ProjectEntry): string[] {
  const key = projectStorageKey(project);
  return project.paths.flatMap((checkout) => {
    try {
      const resolved = resolveProject(checkout.path);
      return resolved !== null && projectStorageKey(resolved) === key ? [checkout.path] : [];
    } catch (error) {
      if (error instanceof ProjectRegistryError) return [];
      throw error;
    }
  });
}

// The candidate of an indexed page, and its hit. The page file is read again, so its origin, decision day, state and text come from the
// file and not from the index. The index may be older than the file: the sha256 of the bytes read now tells which version is on disk,
// and the text and the approval both come from that version. A page that is no longer active, or has no readable decision day, is not
// a candidate.
function candidateOf(project: ProjectEntry, match: MemoryWikiMatch, approved: ReadonlyMap<string, string>): Found | null {
  const file = basename(match.doc.path);
  const version = pageVersionOf(match.doc.path, file);
  if (version === null || !isActivePage(version.page)) return null;
  const { page, sha256 } = version;
  const day = DAY.exec(page.frontmatter.valid_from ?? page.frontmatter.created);
  if (day === null) return null;
  return {
    candidate: {
      id: file,
      project: project.id,
      source: 'wiki',
      branch: null,
      title: page.frontmatter.title,
      date: day[0],
      origin: originOf(page),
      state: 'active',
      sha256,
      approved: approved.get(file) === sha256,
    },
    hit: { text: `${page.frontmatter.title}. ${page.content}`, score: match.score, tags: [...page.frontmatter.tags] },
  };
}

// A page file as it is on disk now, with the sha256 of the bytes it was parsed from, so the page and the sha256 describe one version.
// Null when the file is missing or cannot be parsed.
function pageVersionOf(path: string, filename: string): { page: WikiPage; sha256: string } | null {
  if (!existsSync(path)) return null;
  try {
    const bytes = readFileSync(path);
    const parsed = parseFrontmatter(bytes.toString('utf-8'));
    if (!parsed) return null;
    return { page: { filename, frontmatter: parsed.frontmatter, content: parsed.content }, sha256: sha256Hex(bytes) };
  } catch {
    return null;
  }
}

/**
 * The active pages of a checkout with no readable index, ranked from their files by the word ranking of memory-rank.ts. A page is
 * a result only with a readable decision day, as an indexed one is.
 */
function rankedPages(
  checkout: string,
  project: ProjectEntry,
  query: string,
  mode: MemoryMatchMode,
  now: number,
  approved: ReadonlyMap<string, string>,
): Found[] {
  const dir = getWikiDir(checkout);
  const ranks = readAllPages(checkout).filter(isActivePage).map((page) => ({ page, rank: rankOfPage(project, page) }));
  const pageOf = new Map<MemoryRankCandidate, WikiPage>(ranks.map(({ page, rank }): [MemoryRankCandidate, WikiPage] => [rank, page]));
  const ranked = rankMemory(
    { text: query, project: '', today: new Date(now).toISOString().slice(0, 10) },
    ranks.map(({ rank }) => rank),
  );
  return ranked.flatMap((hit): Found[] => {
    const listed = pageOf.get(hit.candidate);
    if (listed === undefined) return [];
    // The page is read again, so its text, day, origin and sha256 all come from the same bytes. A page gone since the ranking is skipped.
    const version = pageVersionOf(join(dir, listed.filename), listed.filename);
    if (version === null || !isActivePage(version.page)) return [];
    const { page, sha256 } = version;
    const day = DAY.exec(page.frontmatter.valid_from ?? page.frontmatter.created);
    const text = `${page.frontmatter.title}. ${page.content}`;
    if (day === null || (mode === 'all' && !holdsEveryWord(text, query))) return [];
    return [{
      candidate: {
        id: page.filename,
        project: project.id,
        source: 'wiki',
        branch: null,
        title: page.frontmatter.title,
        date: day[0],
        origin: originOf(page),
        state: 'active',
        sha256,
        approved: approved.get(page.filename) === sha256,
      },
      hit: { text, score: hit.score, tags: [...page.frontmatter.tags] },
    }];
  });
}

// The memory-rank.ts candidate of a page of another project. Its project is the project's identifier, which the query does not
// name, so the page is ranked as another project's entry.
function rankOfPage(project: ProjectEntry, page: WikiPage): MemoryRankCandidate {
  const fm = page.frontmatter;
  const validUntil = DAY.exec(fm.valid_until ?? '')?.[0];
  return {
    id: page.filename,
    project: project.id,
    scope: 'project',
    kind: 'wiki',
    title: fm.title,
    aliases: fm.aliases ?? [],
    tags: fm.tags,
    body: page.content,
    created: EPOCH_DAY,
    ...(validUntil === undefined ? {} : { validUntil }),
  };
}

function holdsEveryWord(text: string, query: string): boolean {
  const have = new Set(tokensOf(foldText(text)));
  return tokensOf(foldText(query)).every((token) => have.has(token));
}

// The origin of a page: its origin field; else `imported` for the imported tag, as the importers write no origin field; else `agent` for
// the auto-captured tag; else `owner`. The same order as the origin of this project's own pages in recall-tools.ts.
function originOf(page: WikiPage): WikiOrigin {
  if (page.frontmatter.origin !== undefined) return page.frontmatter.origin;
  if (page.frontmatter.tags.includes('imported')) return 'imported';
  return page.frontmatter.tags.includes('auto-captured') ? 'agent' : 'owner';
}
