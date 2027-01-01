/**
 * Finds the memory entries that a draft resembles: the wiki entries of its project and the notes that Claude Code keeps
 * for it. The ranking is memory-rank.ts's. Tags and categories take no part in the choice, and no list of words of any
 * language is used: a word is kept or dropped by its length alone. Superseded and withdrawn wiki entries are left out.
 *
 * Read only. listEntries takes the wiki lock, so a caller must not hold that lock while it calls findSimilar.
 */

import { sha256Hex } from '../../hooks/wiki/history.js';
import { localDay } from '../../hooks/wiki/lifecycle.js';
import { type MemoryRankCandidate, rankMemory } from '../../hooks/wiki/memory-rank.js';
import { projectOfWiki, type WikiRoot } from '../../hooks/wiki/storage.js';
import { type EntryRecord, listEntries } from './entries.js';
import { type NativeMemoryEntry, readNativeMemoryEntries } from './native-source.js';

export interface SimilarEntry {
  /** File name of the wiki page, or of the note in the Claude Code memory directory. Source and id name an entry together. */
  id: string;
  source: 'wiki' | 'native';
  title: string;
  /** Revision of the wiki page as read, the value a replacement names; null for a Claude Code note. */
  revision: number | null;
  /** sha256 of the wiki page file as read, or of the note body as readNativeMemoryEntries returns it. */
  sha256: string;
  /** Query terms the entry matches: exact words first, then the terms found through fragments. */
  reason: string[];
}

/** Most similar entries that one draft gets. */
const MAX_SIMILAR = 3;
/** A word without a CJK character is kept only from this many characters: shorter words (particles, articles, pronouns) tell no decisions apart. */
const MIN_WORD_LENGTH = 4;
/** A CJK run is kept only from this many characters: a single character is too common to tell decisions apart. */
const MIN_CJK_RUN_LENGTH = 2;

const CJK_CHAR = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;
/** A CJK run, or a run of letters, marks and digits with no CJK character. Same pattern as memory-rank.ts. */
const RUN = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+|(?:(?![\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF])[\p{L}\p{M}\p{N}])+/gu;

/**
 * The words of a draft that can tell decisions apart, joined by spaces for the ranker. The ranker splits the text into the
 * same runs again, so a CJK run stays whole and keeps its characters and bigrams.
 */
function queryOf(draft: { title: string; content: string }): string {
  const words: string[] = [];
  for (const match of `${draft.title}\n${draft.content}`.matchAll(RUN)) {
    const run = match[0];
    const length = Array.from(run).length;
    const kept = CJK_CHAR.test(run) ? length >= MIN_CJK_RUN_LENGTH : length >= MIN_WORD_LENGTH;
    if (kept) words.push(run);
  }
  return words.join(' ');
}

function wikiCandidate(target: WikiRoot, entry: EntryRecord): MemoryRankCandidate {
  return {
    id: entry.id,
    project: typeof target === 'string' ? target : null,
    scope: typeof target === 'string' ? 'project' : 'global',
    kind: 'wiki',
    title: entry.title,
    aliases: [],
    tags: entry.tags,
    body: entry.content,
    // A page stores the time it was written; the ranker compares days.
    created: entry.created.slice(0, 10),
    validFrom: entry.validFrom,
    validUntil: entry.validUntil,
  };
}

function nativeCandidate(project: string, note: NativeMemoryEntry, today: string): MemoryRankCandidate {
  return {
    id: note.id,
    project,
    scope: 'project',
    kind: 'claude',
    title: note.title,
    aliases: [],
    tags: [],
    body: note.body,
    // The note date is the modification day in UTC, which can be one day after the local day.
    created: note.date > today ? today : note.date,
  };
}

/**
 * The entries of a wiki that resemble the draft, at most MAX_SIMILAR, in the order of the ranker. A project also has the notes
 * of the Claude Code memory; the global library has none. Returns nothing when the draft has no word that tells decisions apart.
 */
export function findSimilar(
  project: WikiRoot,
  draft: { title: string; content: string },
  env: NodeJS.ProcessEnv = process.env,
): SimilarEntry[] {
  const text = queryOf(draft);
  if (text === '') return [];
  const today = localDay(new Date());

  const sources = new Map<MemoryRankCandidate, Omit<SimilarEntry, 'reason'>>();
  for (const entry of listEntries(project)) {
    if (entry.lifecycle !== 'active') continue;
    const candidate = wikiCandidate(project, entry);
    sources.set(candidate, {
      id: entry.id,
      source: 'wiki',
      title: entry.title,
      revision: entry.revision,
      sha256: entry.sha256,
    });
  }
  if (typeof project === 'string') {
    for (const note of readNativeMemoryEntries(project, env)) {
      const candidate = nativeCandidate(project, note, today);
      sources.set(candidate, {
        id: note.id,
        source: 'native',
        title: note.title,
        revision: null,
        sha256: sha256Hex(note.body),
      });
    }
  }

  const hits = rankMemory({ text, project: projectOfWiki(project), today }, [...sources.keys()]);
  const similar: SimilarEntry[] = [];
  for (const hit of hits) {
    const source = sources.get(hit.candidate);
    if (source === undefined) continue;
    similar.push({ ...source, reason: [...hit.reason.words, ...hit.reason.fragments] });
    if (similar.length === MAX_SIMILAR) break;
  }
  return similar;
}
