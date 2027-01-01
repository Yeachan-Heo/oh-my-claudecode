/**
 * Search of the memory of other projects. Only projects whose consent is set in the registry are read, and only their wiki pages.
 * Each live checkout is searched through its index with readOnly and localOnly: nothing is built, refreshed or sent. Without an
 * index (no SQLite engine) the active pages of the checkout are ranked from their files with the same word ranking. A project
 * without consent is never opened, and neither is a checkout that no longer exists, is refused, or has a refused memory location:
 * its index and its pages stay untouched. The result is one group in the shape mergeMemoryResults takes, with the text of each
 * result and whether the owner of that project approved the page's text. Names and counts of other projects are visible only when
 * the user consented to them.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { sha256Hex } from '../../hooks/wiki/history.js';
import {
  foldText,
  type MemoryMatchMode,
  type MemoryWikiMatch,
  searchMemoryWiki,
  tokensOf,
} from '../../hooks/wiki/memory-index.js';
import { type MemoryRankCandidate, rankMemory } from '../../hooks/wiki/memory-rank.js';
import { getWikiDir, isActivePage, parseFrontmatter, readAllPages } from '../../hooks/wiki/storage.js';
import type { WikiOrigin, WikiPage } from '../../hooks/wiki/types.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { ApprovalError, approvedHashesOf } from './approvals.js';
import { type MemoryCandidate, type MemoryGroup, MAX_OTHER_PROJECT_RESULTS } from './merge-results.js';
import { listProjects, type ProjectEntry, ProjectRegistryError, projectStorageKey, resolveProject } from './projects.js';

export interface OtherProjectsOptions {
  /** Directory of the current session. Its own project is left out here, because it is searched as the project's memory. */
  readonly currentDirectory: string;
  /** Clock of the search in epoch milliseconds. Default: now. */
  readonly now?: number;
  /** `all` keeps only the pages that hold every query word; `any` (default) keeps the matches of the index. */
  readonly mode?: MemoryMatchMode;
}

/** The text and the score of one result of the group. */
export interface OtherProjectHit {
  readonly text: string;
  readonly score: number;
}

export interface OtherProjectsSearch {
  /** Results of consented projects, at most MAX_OTHER_PROJECT_RESULTS, in the shape mergeMemoryResults takes. */
  readonly group: MemoryGroup;
  /** True only when at least one consented project was searched. It carries no names and no counts. */
  readonly otherProjectsSearched: boolean;
  /** The text and score of each result, by otherHitKey. */
  readonly hits: ReadonlyMap<string, OtherProjectHit>;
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
 * Searches the wiki pages of every consented project, except the project of `currentDirectory`. Nothing is searched when the
 * query is blank, when the current directory cannot be identified, or when the registry is damaged: a damaged registry grants
 * no consent.
 */
export async function searchConsentedProjects(query: string, options: OtherProjectsOptions): Promise<OtherProjectsSearch> {
  if (query.trim() === '') return nothingSearched();

  const registry = readConsentScope(options.currentDirectory);
  if (registry === null) return nothingSearched();
  const { projects, currentKey } = registry;
  const mode = options.mode ?? 'any';
  const now = options.now ?? Date.now();

  const found: Found[] = [];
  let otherProjectsSearched = false;
  for (const project of projects) {
    if (!project.consent || projectStorageKey(project) === currentKey) continue;
    for (const checkout of liveCheckouts(project)) {
      if (locationRefused(checkout)) continue;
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

  found.sort((a, b) => b.hit.score - a.hit.score);
  const entries: MemoryCandidate[] = [];
  const hits = new Map<string, OtherProjectHit>();
  for (const { candidate, hit } of found) {
    if (entries.length === MAX_OTHER_PROJECT_RESULTS) break;
    const key = otherHitKey(candidate.project, candidate.id);
    if (hits.has(key)) continue;
    hits.set(key, hit);
    entries.push(candidate);
  }
  return { group: { scope: 'other-project', entries }, otherProjectsSearched, hits };
}

function nothingSearched(): OtherProjectsSearch {
  return { group: { scope: 'other-project', entries: [] }, otherProjectsSearched: false, hits: new Map() };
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

// A checkout whose memory location OMC_MEMORY=1 refuses has no wiki to read. Only that checkout is skipped: the others are still
// searched, and any other error still propagates. The gate is the one searchMemoryWiki applies.
function locationRefused(checkout: string): boolean {
  return memorySwitch('memory', process.env) && !resolveMemoryLocation(checkout, process.env).ok;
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
  // The preview is cut from the indexed text, so it is shown only while the file still holds that text.
  const body = sha256 === match.doc.sha256 ? match.preview.text : page.content;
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
    hit: { text: `${page.frontmatter.title}. ${body}`, score: match.score },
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
      hit: { text, score: hit.score },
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

// A page without an origin is the owner's, unless an agent captured it. The index weights the same pages the same way.
function originOf(page: WikiPage): WikiOrigin {
  if (page.frontmatter.origin !== undefined) return page.frontmatter.origin;
  return page.frontmatter.tags.includes('auto-captured') ? 'agent' : 'owner';
}
