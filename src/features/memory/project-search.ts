/**
 * Search of the memory of other projects. Only projects whose consent is set in the registry are read, and only their wiki pages,
 * through the index of each live checkout with readOnly and localOnly: nothing is built, refreshed or sent. A project without
 * consent is never opened, and neither is a checkout that no longer exists or is refused: its index and its pages stay untouched.
 * The result is one group in the shape mergeMemoryResults takes. Names and counts of other projects are visible only when the
 * user consented to them.
 */
import { basename } from 'node:path';
import { type MemoryWikiMatch, searchMemoryWiki } from '../../hooks/wiki/memory-index.js';
import { isActivePage, readPageFile } from '../../hooks/wiki/storage.js';
import type { WikiOrigin, WikiPage } from '../../hooks/wiki/types.js';
import { type MemoryCandidate, type MemoryGroup, MAX_OTHER_PROJECT_RESULTS } from './merge-results.js';
import { listProjects, type ProjectEntry, ProjectRegistryError, projectStorageKey, resolveProject } from './projects.js';

export interface OtherProjectsOptions {
  /** Directory of the current session. Its own project is left out here, because it is searched as the project's memory. */
  readonly currentDirectory: string;
  /** Clock of the search in epoch milliseconds. Default: now. */
  readonly now?: number;
}

export interface OtherProjectsSearch {
  /** Results of consented projects, at most MAX_OTHER_PROJECT_RESULTS, in the shape mergeMemoryResults takes. */
  readonly group: MemoryGroup;
  /** True only when at least one consented project was searched. It carries no names and no counts. */
  readonly otherProjectsSearched: boolean;
}

const DAY = /^\d{4}-\d{2}-\d{2}/;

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

  const found: Array<{ project: ProjectEntry; match: MemoryWikiMatch }> = [];
  let otherProjectsSearched = false;
  for (const project of projects) {
    if (!project.consent || projectStorageKey(project) === currentKey) continue;
    for (const checkout of liveCheckouts(project)) {
      const search = await searchMemoryWiki(checkout, query, {
        kinds: ['wiki'],
        scopes: ['project'],
        limit: MAX_OTHER_PROJECT_RESULTS,
        localOnly: true,
        readOnly: true,
        now: options.now,
      });
      if (search === null) continue;
      otherProjectsSearched = true;
      for (const match of search.matches) found.push({ project, match });
    }
  }

  found.sort((a, b) => b.match.score - a.match.score);
  const entries: MemoryCandidate[] = [];
  const seen = new Set<string>();
  for (const { project, match } of found) {
    if (entries.length === MAX_OTHER_PROJECT_RESULTS) break;
    const candidate = candidateOf(project, match);
    if (candidate === null) continue;
    const key = `${projectStorageKey(project)}\0${candidate.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(candidate);
  }
  return { group: { scope: 'other-project', entries }, otherProjectsSearched };
}

function nothingSearched(): OtherProjectsSearch {
  return { group: { scope: 'other-project', entries: [] }, otherProjectsSearched: false };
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

// The candidate of an indexed page. The page file is read again, so its origin, decision day and state come from the file and
// not from the index. A page that is no longer active, or has no readable decision day, is not a candidate.
function candidateOf(project: ProjectEntry, match: MemoryWikiMatch): MemoryCandidate | null {
  const file = basename(match.doc.path);
  const page = readPageFile(match.doc.path, file);
  if (page === null || !isActivePage(page)) return null;
  const day = DAY.exec(page.frontmatter.valid_from ?? page.frontmatter.created);
  if (day === null) return null;
  return {
    id: file,
    project: project.id,
    source: 'wiki',
    branch: null,
    title: page.frontmatter.title,
    date: day[0],
    origin: originOf(page),
    state: 'active',
    sha256: match.doc.sha256,
  };
}

// A page without an origin is the owner's, unless an agent captured it. The index weights the same pages the same way.
function originOf(page: WikiPage): WikiOrigin {
  if (page.frontmatter.origin !== undefined) return page.frontmatter.origin;
  return page.frontmatter.tags.includes('auto-captured') ? 'agent' : 'owner';
}
