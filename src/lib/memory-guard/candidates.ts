/**
 * The stored memory items a write is judged against: active wiki pages and the
 * notes and directives of the project memory.
 */

import { readAllPages, isActivePage } from '../../hooks/wiki/storage.js';
import { memoryIndexEnabled, searchMemoryWiki } from '../../hooks/wiki/memory-index.js';
import { loadProjectMemory } from '../../hooks/project-memory/storage.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { CANDIDATE_LIMIT, type WriteCandidate, type WriteInput } from './verdict.js';
import { candidateOf, memoryItemsOf, wikiBody, wikiIdOf } from './items.js';
import { policyDirsOf } from '../external-policy.js';

/** Active wiki pages of the project, read from disk. */
export function wikiCandidates(root: string): WriteCandidate[] {
  return readAllPages(root)
    .filter(isActivePage)
    .map(page => ({
      id: wikiIdOf(page.filename),
      kind: 'wiki' as const,
      title: page.frontmatter.title,
      text: wikiBody(page.content),
      tags: page.frontmatter.tags,
      category: page.frontmatter.category,
    }));
}

/**
 * The wiki pages the memory index (OMC_MEMORY_INDEX=1) ranks best for the write. `cwd` is the working directory of the write:
 * its security switch applies to the remote embedding of the query (see policyDirsOf).
 * Null when the index is not usable, so the caller reads the pages from disk instead.
 */
async function indexedWikiCandidates(root: string, input: WriteInput, cwd: string): Promise<WriteCandidate[] | null> {
  const search = await searchMemoryWiki(root, `${input.title} ${input.text}`, {
    mode: 'any',
    kinds: ['wiki'],
    scopes: ['project'],
    limit: CANDIDATE_LIMIT * 4,
    policyDirs: policyDirsOf(cwd, root),
  });
  if (!search) return null;
  return search.matches.map(({ doc }) => ({
    id: doc.id,
    kind: 'wiki' as const,
    title: doc.title,
    text: wikiBody(doc.content),
    tags: doc.tags,
    category: doc.category,
  }));
}

/**
 * The candidates for a write. `memory` is the project memory to compare with; undefined loads it from disk. `exclude` drops the item being written (a wiki id or a note or directive id).
 * `cwd` is the working directory of the write, process.cwd() when omitted: the tools without a workingDirectory write there.
 */
export async function gatherCandidates(
  root: string,
  memoryRoot: string,
  input: WriteInput,
  memory: ProjectMemory | null | undefined,
  exclude?: string,
  cwd: string = process.cwd(),
): Promise<WriteCandidate[]> {
  const indexed = memoryIndexEnabled() ? await indexedWikiCandidates(root, input, cwd) : null;
  const wiki = (indexed ?? wikiCandidates(root)).filter(({ id }) => id !== exclude);
  const project = memory === undefined ? await loadProjectMemory(memoryRoot) : memory;
  const items = project
    ? memoryItemsOf(project)
      .filter(({ id }) => id !== exclude)
      .map(({ id, item }) => candidateOf(id, item))
    : [];
  return [...wiki, ...items];
}
