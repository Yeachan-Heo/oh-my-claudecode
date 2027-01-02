/**
 * Finds the memory entries that a draft resembles: the wiki entries of its project and the notes that Claude Code keeps
 * for it. The ranking is memory-rank.ts's. Categories take no part in the choice; the words of tags count, weighted below
 * the title and the aliases. A one-character word is a query term only when it is a letter outside Latin, Greek and Cyrillic,
 * while a short name such as API or TTL counts, and the ranker weighs each word by how many entries use it. Superseded and
 * withdrawn wiki entries are left out, and so is a Claude Code note that an active entry replaced, for as long as the note
 * keeps the text the entry names.
 *
 * Read only. listEntries takes the wiki lock, so a caller must not hold that lock while it calls findSimilar.
 */

import { join } from 'node:path';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { nativeMemoryDir } from '../../../scripts/lib/native-memory-dir.mjs';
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

/**
 * Key of a Claude Code note that an active entry replaced: the path of the note and the sha256 of the text the entry names.
 * The same key as memory-index.ts uses, so a replaced note is left out of the index and out of this search alike.
 */
function noteKey(path: string, sha256: string): string {
  return `${path}\n${sha256}`;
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
 * of the Claude Code memory; the global library has none. Returns nothing when no word of the draft matches an entry.
 */
export function findSimilar(
  project: WikiRoot,
  draft: { title: string; content: string },
  env: NodeJS.ProcessEnv = process.env,
): SimilarEntry[] {
  const text = `${draft.title}\n${draft.content}`;
  const today = localDay(new Date());
  const entries = listEntries(project);
  const replaced = new Set<string>();
  for (const entry of entries) {
    const note = entry.replacedNote;
    if (entry.lifecycle === 'active' && note !== undefined) replaced.add(noteKey(note.path, note.sha256));
  }

  const sources = new Map<MemoryRankCandidate, Omit<SimilarEntry, 'reason'>>();
  for (const entry of entries) {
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
    const dir = nativeMemoryDir(project, env);
    for (const note of readNativeMemoryEntries(project, env)) {
      const sha256 = sha256Hex(note.body);
      if (dir !== null && replaced.has(noteKey(join(dir, note.id), sha256))) continue;
      const candidate = nativeCandidate(project, note, today);
      sources.set(candidate, {
        id: note.id,
        source: 'native',
        title: note.title,
        revision: null,
        sha256,
      });
    }
  }

  const hits = rankMemory({ text, project: projectOfWiki(project), today, memory: memorySwitch('memory', env) }, [...sources.keys()]);
  const similar: SimilarEntry[] = [];
  for (const hit of hits) {
    const source = sources.get(hit.candidate);
    if (source === undefined) continue;
    similar.push({ ...source, reason: [...hit.reason.words, ...hit.reason.fragments] });
    if (similar.length === MAX_SIMILAR) break;
  }
  return similar;
}
