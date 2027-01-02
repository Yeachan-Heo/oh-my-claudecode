/**
 * Finds the memory entries that a draft resembles: the wiki entries of its project and of the global library, the notes that Claude
 * Code keeps for the project, and the project's rules, notes and notepad. The ranking is memory-rank.ts's. Categories take no part in
 * the choice; the words of tags count, weighted below the title and the aliases. A one-character word is a query term only when it is a
 * letter outside Latin, Greek and Cyrillic, while a short name such as API or TTL counts, and the ranker weighs each word by how many
 * entries use it. Superseded and withdrawn wiki entries are left out, and so is a Claude Code note that an active entry replaced, for as
 * long as the note keeps the text the entry names.
 *
 * The search shows only what the memory shows. The rules, notes and notepad of the project are searched only under OMC_MEMORY=1. There a
 * rule or a manual note is found only while this computer approves its text; an automatic learned note needs no approval, as in recall.
 * An off-record session finds nothing, and a wiki entry that names an off-record session as its source is left out. Each entry names where it is kept and the command or tool that changes it. The search
 * changes nothing. A source that cannot be read is left out and added to `unavailable`; the search goes on with the others.
 *
 * Read only. listEntries takes the wiki lock, so a caller must not hold that lock while it calls findSimilar.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { nativeMemoryDir } from '../../../scripts/lib/native-memory-dir.mjs';
import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';
import { dayOf, identifiedDirectivesOf, identifiedNotesOf, isAutomaticNote } from '../../hooks/memory-recall/candidates.js';
import { getNotepadPath, getPriorityContext, sessionWorkingMemory } from '../../hooks/notepad/index.js';
import { isDirectiveActive } from '../../hooks/project-memory/directive-lifecycle.js';
import { getMemoryPath, normalizeProjectMemory } from '../../hooks/project-memory/storage.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { sha256Hex } from '../../hooks/wiki/history.js';
import { localDay } from '../../hooks/wiki/lifecycle.js';
import { type MemoryRankCandidate, rankMemory } from '../../hooks/wiki/memory-rank.js';
import { getWikiDir, projectOfWiki, type WikiRoot } from '../../hooks/wiki/storage.js';
import { type Approvable, approvableOf } from './approvable.js';
import { type ApprovedHashes, approvedHashesOf } from './approvals.js';
import { type EntryRecord, listEntries } from './entries.js';
import { type NativeMemoryEntry, readNativeMemoryEntries } from './native-source.js';

/** What an entry of the search is: a wiki page, a Claude Code note, a note of the project memory, a rule, or the notepad. */
export type SimilarSource = 'wiki' | 'native' | 'note' | 'directive' | 'notepad';

/** A source the search could not read. The search goes on without it. */
export type UnavailableSource = 'project-memory' | 'approvals' | 'notepad';

export interface SimilarEntry {
  /**
   * File name of the wiki page, or of the note in the Claude Code memory directory; the id of a rule or a note of the project memory;
   * priority or working for the notepad. Source and id name an entry together.
   */
  id: string;
  source: SimilarSource;
  title: string;
  /** Revision of the wiki page as read, the value a replacement names; null for every other source. */
  revision: number | null;
  /** sha256 of the wiki page file as read, of the note body as readNativeMemoryEntries returns it, or of the text of a rule, a note or the notepad section. */
  sha256: string;
  /** Query terms the entry matches: exact words first, then the terms found through fragments. */
  reason: string[];
  /** Where the entry is kept: the wiki folder, the Claude Code note file, the project memory file or the notepad file. */
  origin: string;
  /** The command or tool that changes the entry. The search does not run it. */
  change: string;
  /** True when memory_save can name the entry in `replaces`: a wiki page or a Claude Code note. */
  replaceable: boolean;
}

/** Most similar entries that one draft gets. */
const MAX_SIMILAR = 3;

/** An entry of the search before its reason: what the result shows of it. */
type Listed = Omit<SimilarEntry, 'reason'>;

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

/** A rule, a note or the notepad of the project as a candidate: the project is its scope, and its text is all there is to match. */
function projectCandidate(
  project: string,
  id: string,
  kind: 'directive' | 'note' | 'notepad',
  title: string,
  body: string,
  created: string,
): MemoryRankCandidate {
  return { id, project, scope: 'project', kind, title, aliases: [], tags: [], body, created };
}

/** True when this session is off-record. An off-record session finds nothing. */
function sessionOffRecord(env: NodeJS.ProcessEnv): boolean {
  const session = env.CLAUDE_CODE_SESSION_ID;
  return session !== undefined && offRecordMarkedSync(session, env);
}

/** True when one of the sessions an entry names is off-record: such an entry is left out. */
function sourcedOffRecord(sources: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return sources.some(session => offRecordMarkedSync(session, env));
}

/**
 * The project memory file of the project as the file holds it now: null when there is none. Throws when the file cannot be read or is
 * not JSON. Only the file of the project itself is read, never a shared file that may name another project.
 */
function projectMemoryOf(project: string): ProjectMemory | null {
  let content: string;
  try {
    content = readFileSync(getMemoryPath(project), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const memory: unknown = JSON.parse(content);
  if (typeof memory !== 'object' || memory === null) throw new Error('the project memory is not an object');
  return normalizeProjectMemory(memory as ProjectMemory);
}

/**
 * The rules and the notes of the project memory that the draft may resemble: a rule that is active and not conflicted, and a note that
 * is not conflicted and has text, when this computer approves its text or it is an automatic note.
 */
function memoryItemsOf(project: string, now: number, sources: Map<MemoryRankCandidate, Listed>, unavailable: Set<UnavailableSource>): void {
  let memory: ProjectMemory | null;
  try {
    memory = projectMemoryOf(project);
  } catch {
    unavailable.add('project-memory');
    return;
  }
  if (memory === null) return;

  let approved: ApprovedHashes | null = null;
  try {
    approved = approvedHashesOf(project);
  } catch {
    unavailable.add('approvals');
  }
  const approvedItem = (item: Approvable): boolean => approved?.project.get(item.entryId) === item.sha256;

  for (const { id, directive, writtenAt } of identifiedDirectivesOf(project, memory)) {
    if (directive.conflicted === true || !isDirectiveActive(directive, now)) continue;
    const approvable = approvableOf({ kind: 'directive', directive });
    if (!approvedItem(approvable)) continue;
    sources.set(projectCandidate(project, id, 'directive', directive.directive, directive.directive, dayOf(writtenAt, now)), {
      id,
      source: 'directive',
      title: directive.directive,
      revision: null,
      sha256: approvable.sha256,
      origin: getMemoryPath(project),
      change: `project_memory_remove_directive id=${id}`,
      replaceable: false,
    });
  }

  for (const { id, note, writtenAt } of identifiedNotesOf(project, memory)) {
    if (note.conflicted === true || note.content.trim() === '') continue;
    const approvable = approvableOf({ kind: 'note', note });
    if (!isAutomaticNote(note) && !approvedItem(approvable)) continue;
    sources.set(projectCandidate(project, id, 'note', '', note.content, dayOf(writtenAt, now)), {
      id,
      source: 'note',
      title: note.category !== '' ? note.category : 'uncategorized',
      revision: null,
      sha256: approvable.sha256,
      origin: getMemoryPath(project),
      change: 'project_memory_write',
      replaceable: false,
    });
  }
}

/**
 * The notepad of the project: its Priority Context, and the Working Memory entries that this session wrote. The entries of other
 * sessions are not read here. The notepad is working state, so it needs no approval.
 */
function notepadOf(project: string, env: NodeJS.ProcessEnv, today: string, sources: Map<MemoryRankCandidate, Listed>, unavailable: Set<UnavailableSource>): void {
  let origin: string;
  try {
    origin = getNotepadPath(project);
  } catch {
    unavailable.add('notepad');
    return;
  }
  try {
    const priority = getPriorityContext(project);
    if (priority !== null && priority.trim() !== '') {
      sources.set(projectCandidate(project, 'notepad-priority', 'notepad', 'Priority Context', priority, today), {
        id: 'priority',
        source: 'notepad',
        title: 'Priority Context',
        revision: null,
        sha256: sha256Hex(priority),
        origin,
        change: 'notepad_write_priority',
        replaceable: false,
      });
    }

    const session = env.CLAUDE_CODE_SESSION_ID;
    const working = session === undefined || session === '' ? null : sessionWorkingMemory(project, session);
    const newest = working?.entries[0];
    if (working !== null && newest !== undefined) {
      const text = working.entries.map(entry => entry.content).join('\n\n');
      sources.set(projectCandidate(project, 'notepad-working', 'notepad', 'Working Memory', text, newest.timestamp.slice(0, 10)), {
        id: 'working',
        source: 'notepad',
        title: 'Working Memory',
        revision: null,
        sha256: sha256Hex(text),
        origin,
        change: 'notepad_prune',
        replaceable: false,
      });
    }
  } catch {
    unavailable.add('notepad');
  }
}

/**
 * The entries of a wiki that resemble the draft, at most MAX_SIMILAR, in the order of the ranker. A project also has the notes of the
 * Claude Code memory, its rules, its notes and its notepad; the global library has none. Returns nothing when no word of the draft
 * matches an entry, and nothing at all in an off-record session. A source that cannot be read is added to `unavailable`.
 */
export function findSimilar(
  project: WikiRoot,
  draft: { title: string; content: string },
  env: NodeJS.ProcessEnv = process.env,
  unavailable: Set<UnavailableSource> = new Set<UnavailableSource>(),
): SimilarEntry[] {
  if (sessionOffRecord(env)) return [];
  const text = `${draft.title}\n${draft.content}`;
  const now = Date.now();
  const today = localDay(new Date(now));
  const entries = listEntries(project);
  const replaced = new Set<string>();
  for (const entry of entries) {
    const note = entry.replacedNote;
    if (entry.lifecycle === 'active' && note !== undefined) replaced.add(noteKey(note.path, note.sha256));
  }

  const sources = new Map<MemoryRankCandidate, Listed>();
  for (const entry of entries) {
    if (entry.lifecycle !== 'active' || sourcedOffRecord(entry.sources, env)) continue;
    sources.set(wikiCandidate(project, entry), {
      id: entry.id,
      source: 'wiki',
      title: entry.title,
      revision: entry.revision,
      sha256: entry.sha256,
      origin: getWikiDir(project),
      change: `omc memory edit ${entry.id}`,
      replaceable: true,
    });
  }
  if (typeof project === 'string') {
    const dir = nativeMemoryDir(project, env);
    for (const note of readNativeMemoryEntries(project, env)) {
      const sha256 = sha256Hex(note.body);
      if (dir !== null && replaced.has(noteKey(join(dir, note.id), sha256))) continue;
      sources.set(nativeCandidate(project, note, today), {
        id: note.id,
        source: 'native',
        title: note.title,
        revision: null,
        sha256,
        origin: dir === null ? note.id : join(dir, note.id),
        change: `memory_save replaces=${note.id} expected_sha256=${sha256}`,
        replaceable: true,
      });
    }
    // The rules, the notes and the notepad are new sources: they are searched only under OMC_MEMORY=1.
    if (memorySwitch('memory', env)) {
      memoryItemsOf(project, now, sources, unavailable);
      notepadOf(project, env, today, sources, unavailable);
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
