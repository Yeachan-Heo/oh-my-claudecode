/**
 * The write guard (OMC_MEMORY_GUARD=1): judges a memory write and applies the
 * conflict policy. A conflict flags both sides (manual_review), or the older side is
 * replaced (newest_wins). Every entry point returns null when the guard is off.
 */

import { historyEnabled } from '../../hooks/wiki/history.js';
import { readPage, updateIndexUnsafe, withWikiLock, writePageUnsafe } from '../../hooks/wiki/storage.js';
import { runWikiLifecycle } from '../../hooks/wiki/lifecycle.js';
import { loadProjectMemory, saveProjectMemory, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { judgeWrite, type WriteInput, type WriteJudgement } from './verdict.js';
import { gatherCandidates } from './candidates.js';
import { assertNoBlacklistedField, assertNotBlacklisted } from './blacklist.js';
import { isAllowedPair } from './conflicts.js';
import { conflictPolicy, memoryGuardEnabled, type ConflictPolicy } from './config.js';
import { writeOrigin } from '../write-origin.js';
import {
  inputOf,
  isWikiId,
  markConflict,
  memoryItemsOf,
  newRequestId,
  removeMemoryItem,
  wikiFilenameOf,
  wikiIdOf,
} from './items.js';

export interface GuardDecision {
  judgement: WriteJudgement;
  policy: ConflictPolicy;
  kind: WriteInput['kind'];
  /** The stored text of each conflicting note, so the reply can show the text newest_wins removed. */
  withText: Map<string, string>;
}

/**
 * Judge a write against the stored memory. `memory` is the project memory to compare with (undefined loads
 * it from memoryRoot, the root of the notes and directives); `exclude` is the id of an item that is being written and must not be compared with itself.
 * `cwd` is the working directory of the write, writeOrigin() when omitted: its security switch applies to the remote embedding of the candidates (see memoryEgress).
 * Throws when the policy cannot be applied: newest_wins replaces a wiki page only with OMC_WIKI_HISTORY=1.
 */
export async function judgeMemoryWrite(
  root: string,
  memoryRoot: string,
  input: WriteInput,
  memory?: ProjectMemory | null,
  exclude?: string,
  cwd: string = writeOrigin(),
): Promise<GuardDecision | null> {
  if (!memoryGuardEnabled()) return null;
  assertNotBlacklisted(root, [input.title, input.text, ...input.tags, ...(input.aliases ?? []), ...(input.sources ?? [])]);
  const candidates = (await gatherCandidates(root, memoryRoot, input, memory, exclude, cwd))
    .filter(candidate => !isAllowedPair(root, input.text, candidate.text));
  const judgement = judgeWrite(input, candidates);
  // A note or a wiki page never removes a user directive: when a directive is among the sides of a conflict, the write is
  // flagged for review instead of replacing the older side.
  const configured = conflictPolicy();
  const policy: ConflictPolicy = configured === 'newest_wins' && input.kind !== 'directive'
    && judgement.with.some(id => id.startsWith('directive:'))
    ? 'manual_review'
    : configured;
  if (input.kind !== 'notepad' && policy === 'newest_wins' && judgement.verdict === 'conflict'
    && judgement.with.some(isWikiId) && !historyEnabled()) {
    throw new Error('OMC_MEMORY_CONFLICT_POLICY=newest_wins replaces a wiki page only with OMC_WIKI_HISTORY=1');
  }
  const withText = new Map(candidates
    .filter(candidate => candidate.kind === 'note' && judgement.with.includes(candidate.id))
    .map(candidate => [candidate.id, candidate.text] as const));
  return { judgement, policy, kind: input.kind, withText };
}

/** A conflicting side as a reply names it: a note with its text, so the text newest_wins removes is shown. */
function sideOf(id: string, withText: Map<string, string>): string {
  const text = withText.get(id);
  return text === undefined ? id : `${id} ${JSON.stringify(text)}`;
}

/** The line a tool result ends with for a write that is not clear. Empty for clear or when the guard is off. */
export function guardLine(decision: GuardDecision | null): string {
  if (!decision || decision.judgement.verdict === 'clear') return '';
  const { verdict, with: ids } = decision.judgement;
  const withIds = ids.length > 0 ? ` with ${ids.join(', ')}` : '';
  // Under newest_wins the conflicting older side is removed or superseded; a notepad write settles nothing.
  const replaced = verdict === 'conflict' && decision.policy === 'newest_wins' && decision.kind !== 'notepad'
    ? `; newest_wins replaced the older side: ${ids.map(id => sideOf(id, decision.withText)).join(', ')}`
    : '';
  return `\nMemory guard: ${verdict}${withIds}${replaced}`;
}

/** Set the conflict flags of a wiki page. MUST NOT be called while the project memory lock is held by the same caller. */
export function flagWikiPage(root: string, filename: string, others: string[]): void {
  withWikiLock(root, () => {
    const page = readPage(root, filename);
    if (!page) return;
    const conflictWith = [...new Set([...(page.frontmatter.conflict_with ?? []), ...others])];
    writePageUnsafe(root, {
      ...page,
      frontmatter: { ...page.frontmatter, conflicted: true, conflict_with: conflictWith },
    }, { op: 'conflict' });
    updateIndexUnsafe(root);
  });
}

function revisionOf(root: string, id: string): number {
  return readPage(root, wikiFilenameOf(id))?.frontmatter.revision ?? 1;
}

/**
 * Write-path settlement for a new wiki page (wiki_ingest, wiki_add). `filename` is the page just written.
 * Memory items are changed under their own lock, taken after the wiki lock is released.
 */
export async function settleWikiWrite(
  root: string,
  memoryRoot: string,
  filename: string,
  decision: GuardDecision | null,
): Promise<void> {
  if (!decision || decision.judgement.verdict !== 'conflict') return;
  const id = wikiIdOf(filename);
  for (const other of decision.judgement.with) {
    if (decision.policy === 'manual_review') {
      flagWikiPage(root, filename, [other]);
      if (isWikiId(other)) flagWikiPage(root, wikiFilenameOf(other), [id]);
      else await flagMemoryCounterpart(memoryRoot, other, id);
    } else if (decision.policy === 'newest_wins') {
      if (isWikiId(other)) {
        runWikiLifecycle(root, {
          action: 'supersede',
          page: filename,
          replaces: [wikiFilenameOf(other)],
          expectedRevision: revisionOf(root, id),
          requestId: newRequestId(),
          reason: 'memory guard: newest write wins',
        });
      } else {
        await removeMemoryCounterpart(memoryRoot, other);
      }
    }
  }
}

/** A note or directive is changed in the project memory at memoryRoot, under that memory's lock. */
async function flagMemoryCounterpart(memoryRoot: string, id: string, other: string): Promise<void> {
  await withProjectMemoryLock(memoryRoot, async () => {
    const memory = await loadProjectMemory(memoryRoot);
    if (!memory) return;
    markConflict(memory, id, other);
    await saveProjectMemory(memoryRoot, memory);
  });
}

async function removeMemoryCounterpart(memoryRoot: string, id: string): Promise<void> {
  await withProjectMemoryLock(memoryRoot, async () => {
    const memory = await loadProjectMemory(memoryRoot);
    if (!memory) return;
    removeMemoryItem(memory, id);
    await saveProjectMemory(memoryRoot, memory);
  });
}

/**
 * Write-path settlement for a note or directive that is already in `memory` (the caller holds the project
 * memory lock and saves the memory afterwards). Wiki sides are changed under the wiki lock.
 */
export function settleMemoryWrite(
  root: string,
  memory: ProjectMemory,
  newId: string,
  decision: GuardDecision | null,
): void {
  if (!decision || decision.judgement.verdict !== 'conflict') return;
  for (const other of decision.judgement.with) {
    if (decision.policy === 'manual_review') {
      markConflict(memory, newId, other);
      if (isWikiId(other)) flagWikiPage(root, wikiFilenameOf(other), [newId]);
      else markConflict(memory, other, newId);
    } else if (decision.policy === 'newest_wins') {
      if (isWikiId(other)) {
        runWikiLifecycle(root, {
          action: 'withdraw',
          page: wikiFilenameOf(other),
          expectedRevision: revisionOf(root, other),
          requestId: newRequestId(),
          reason: 'memory guard: newest write wins',
        });
      } else {
        removeMemoryItem(memory, other);
      }
    }
  }
}

/** JSON with object keys sorted, so one stored item compares equal whatever order its keys were written in. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Judge the notes and directives of `next` that are new or changed against `previous` (project memory
 * written as a whole). Each one is settled in `next`, which the caller saves.
 * Every refusal happens before any settlement: the changed items are all judged first, then settled, so a
 * refused write leaves the wiki pages and the memory as they were. `cwd` is the working directory of the write (see judgeMemoryWrite; writeOrigin() when omitted).
 */
export async function settleChangedMemoryItems(
  root: string,
  memoryRoot: string,
  previous: ProjectMemory | null,
  next: ProjectMemory,
  cwd: string = writeOrigin(),
): Promise<GuardDecision[]> {
  if (!memoryGuardEnabled()) return [];
  // An item is unchanged only when the same id and text were stored before, whatever order its keys were written in.
  const before = new Set(previous ? memoryItemsOf(previous).map(({ id, item }) => `${id}\n${canonicalJson(item)}`) : []);
  const changed = memoryItemsOf(next).filter(({ id, item }) => !before.has(`${id}\n${canonicalJson(item)}`));
  // Two changed items with one id (a caller-supplied timestamp) cannot be told apart later: such a write is refused.
  // An unchanged item that already shares an id is left alone, so a store that holds one can still change its other items.
  const changedPerId = new Map<string, number>();
  for (const { id } of changed) changedPerId.set(id, (changedPerId.get(id) ?? 0) + 1);
  const clash = [...changedPerId].find(([, count]) => count > 1);
  if (clash) throw new Error(`two notes or directives share the id ${clash[0]}; give each one its own timestamp`);
  // A blacklisted text may not reach the memory through any field or key, so the whole memory is checked before anything is judged or changed.
  assertNoBlacklistedField(root, next, previous);

  const judged: Array<{ id: string; decision: GuardDecision | null }> = [];
  for (const { id, item } of changed) {
    judged.push({ id, decision: await judgeMemoryWrite(root, memoryRoot, inputOf(item), next, id, cwd) });
  }
  // Under newest_wins two changed items that conflict with each other would remove each other: the write is refused
  // before anything is settled, so the caller gets the error and nothing is removed.
  const changedIds = new Set(changed.map(({ id }) => id));
  const within = judged.find(({ decision }) => decision?.policy === 'newest_wins'
    && decision.judgement.verdict === 'conflict'
    && decision.judgement.with.some(other => changedIds.has(other)));
  if (within) {
    throw new Error(`${within.id} conflicts with another note or directive of this write; under newest_wins write them one at a time`);
  }
  // An older side is removed once, even when several changed items conflict with it.
  const removed = new Set<string>();
  const decisions: GuardDecision[] = [];
  for (const { id, decision } of judged) {
    if (!decision) continue;
    const pending = decision.policy === 'newest_wins'
      ? { ...decision, judgement: { ...decision.judgement, with: decision.judgement.with.filter(other => !removed.has(other)) } }
      : decision;
    settleMemoryWrite(root, next, id, pending);
    if (decision.policy === 'newest_wins') for (const other of decision.judgement.with) removed.add(other);
    decisions.push(decision);
  }
  return decisions;
}
