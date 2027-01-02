/**
 * The memory context of a session start under OMC_MEMORY=1: the rules (project directives and manual notes) and the approved pages.
 * The Priority Context of the notepad, the environment page and the summary are not part of it: the start shows those itself.
 * The working notes of a compaction are returned apart, as `working`.
 *
 * Rules are ranked the way the project summary ranks them (project-memory/formatter.ts), among the items the start may show: approved
 * items, automatic notes, and the not-reviewed list (features/memory/transition.ts). Nothing else reaches the context. Pages pass the
 * consent check the recall uses (startReadingOf), the memory utility attenuation, and the secret gate and masking of the recall.
 * Each block is kept within its character limit (select.ts). Without OMC_MEMORY=1 nothing is returned.
 *
 * The module records nothing: the caller records the items it wrote out with commitSessionStartMemory (memory-recall/bridge.ts).
 * The waiting count is returned as waitingLine, outside the blocks: the hook writes it after the untrusted-data envelope.
 */

import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';
import { loadSecretLiterals } from '../../../scripts/lib/secret-literals.mjs';
import { approvableOf, type Approvable } from '../../features/memory/approvable.js';
import { NOT_REVIEWED_LABEL, notReviewedItemsOf, notReviewedItemsReadOnlyOf } from '../../features/memory/transition.js';
import { isTunerOn } from '../../features/tuner/state.js';
import {
  AUTOMATIC_LABEL,
  type EligibleItem,
  identifiedDirectivesOf,
  identifiedNotesOf,
  isAutomaticNote,
  shownTextOf,
  startReadingOf,
  type Candidate,
} from '../memory-recall/candidates.js';
import { cpSlice } from '../memory-recall/format.js';
import { maskMemoryText } from '../memory-recall/gate.js';
import { attenuatedIds, dedupedRecently, type ShownPage } from '../memory-recall/recall.js';
import { emptyState, readState } from '../memory-recall/state.js';
import { getPriorityContext, sessionWorkingMemory } from '../notepad/index.js';
import { MAX_DIRECTIVE_ITEMS, MAX_LEARNING_ITEMS, scoreDirective, scoreLearning } from '../project-memory/formatter.js';
import { hotPathScopeOf } from '../project-memory/hot-path-tracker.js';
import { isDirectiveActive } from '../project-memory/directive-lifecycle.js';
import { resolveMemoryUtilityRoot, resolveSessionMemoryRoot } from '../project-memory/root.js';
import type { ProjectMemory, ProjectMemoryContext } from '../project-memory/types.js';
import { charsOf, entryItems, otherSessionsNote, selectBlock, type BlockItem } from './select.js';

/**
 * The character limit of each block at a session start. Room the rules or the pages leave unused goes to the next of them. The working
 * notes have their own limit: they are a separate block, not packed with the rules and pages.
 */
export const START_LIMITS = { rules: 700, pages: 1200, working: 600 } as const;

/** The room the pages block keeps for the line that counts the items left out: a page line never takes it. */
const OMITTED_LINE_RESERVE = 100;
/** The most characters of one approved page line, with the room for the line that counts the items left out. */
const PAGE_LINE_CHARS = START_LIMITS.pages - OMITTED_LINE_RESERVE;
/** The most characters of the title of an approved page on its line. */
const PAGE_TITLE_CHARS = 200;

/** The kind of a block a start shows: the caller labels each one by it. */
export type MemoryBlockKind = 'rules' | 'pages';

/** Whether a SessionStart source means the context was emptied: a compaction or a clear. */
function isAfterClear(source?: string): boolean {
  return source === 'compact' || source === 'clear';
}

export interface MemoryContextInput {
  /** The payload's directory: the session memory root and the project memory are resolved from it. */
  cwd: string;
  /** The session whose dedupe window the pages are checked against, and whose off-record marker decides whether the not-reviewed list is taken or only read. */
  sessionId: string;
  /** The SessionStart source. After a compaction or a clear no page is held back by the dedupe window. */
  source?: string;
  env?: NodeJS.ProcessEnv;
  /** The epoch ms the validity and the ages are judged at. Defaults to now. */
  now?: number;
}

/** A block of the memory context: its kind and its text. */
export interface MemoryBlock {
  kind: MemoryBlockKind;
  text: string;
}

export interface MemoryContext {
  /** The non-empty blocks in order: the rules, then the pages. The caller labels and joins them. */
  blocks: MemoryBlock[];
  /**
   * The approved pages and approved rules the blocks show in full. Automatic notes are approved rules. A rule on the not-reviewed list is
   * shown but not recorded. The caller records them with commitSessionStartMemory once the blocks are written out.
   */
  shown: ShownPage[];
  /** The items of every kind (pages, directives, notes, claims) that have no approval of their current text. */
  waiting: number;
  /** The line that counts them and names `omc memory review`, or null when none waits. When the approvals cannot be read, the line says so instead. Written outside the blocks, after the untrusted-data envelope. */
  waitingLine: string | null;
  /**
   * The working notes this session wrote, newest first, as block text. Only on a compaction start; null otherwise. The notes are read,
   * never recorded, and they are the session's own notes, so no approval is asked for them.
   */
  working: string | null;
}

interface PendingBlock {
  kind: MemoryBlockKind;
  items: BlockItem[];
  /** A line that keeps its place at the end of the block and is not counted among the items left out. */
  tail: string | null;
  limit: number;
}

/** A rule line: the approved item it shows, or null when the line is a not-reviewed item, which nothing approved. */
interface RuleEntry extends BlockItem {
  candidate: Candidate | null;
}

interface Rules {
  items: RuleEntry[];
  tail: string | null;
}

/** A text on one line: its white space runs become one space. */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The key of an item on the not-reviewed list: its identifier and the sha256 of the text shown. */
function reviewKeyOf(approvable: Approvable): string {
  return `${approvable.entryId}\n${approvable.sha256}`;
}

/** The entries with the highest scores, at most `max`, in score order. Equal scores keep the order the memory holds them in. */
function topOf(scored: ReadonlyArray<{ score: number; entry: RuleEntry }>, max: number): RuleEntry[] {
  return [...scored].sort((a, b) => b.score - a.score).slice(0, max).map(item => item.entry);
}

/** The line that replaces the waiting count when the approvals cannot be read: the approved items are then left out, so none is counted. */
const APPROVALS_UNREADABLE_LINE = 'Approvals cannot be read; approved rules and pages are left out. Run "omc memory status".';

/** The line that counts the items waiting for approval, or null when none waits. It names the review command, which lists every kind. */
function waitingLineOf(waiting: number): string | null {
  if (waiting === 0) return null;
  return `[Memory: ${waiting === 1 ? '1 item waits' : `${waiting} items wait`} for approval; review them with \`omc memory review\`.]`;
}

/**
 * The rules of the project, ranked as the project summary ranks them: the highest ranked directives (critical first, then the newest) and
 * manual notes, at most three of each. Only items the start may show are ranked: an approved item (`approved`, the one the recall uses),
 * an automatic note, and an item on the not-reviewed list (`notReviewed`, keys of reviewKeyOf). Any other directive or note is left out, so
 * no unapproved text reaches the context. A not-reviewed item carries NOT_REVIEWED_LABEL and has no candidate, so it is not recorded.
 * A directive with a waiting correction from the offline tuner shows its own text, never the correction; the line counts the corrections.
 * A rule line links to its item only when the item is approved.
 */
function rulesOf(
  memory: ProjectMemory | null,
  root: string,
  cwd: string,
  now: number,
  tunerOn: boolean,
  approved: ReadonlyMap<string, Candidate>,
  notReviewed: ReadonlySet<string>,
): Rules {
  if (memory === null) return { items: [], tail: null };

  const pendingCorrections = identifiedDirectivesOf(root, memory)
    .filter(({ directive }) => isDirectiveActive(directive, now) && directive.provisional !== undefined).length;
  const context: ProjectMemoryContext = { workingDirectory: hotPathScopeOf(root, cwd), now, tunerOn };

  // The marker of the item's line, or null when the item may not be shown at all.
  const shownAs = (id: string, approvable: Approvable): { candidate: Candidate | null; marker: string } | null => {
    const candidate = approved.get(id);
    if (candidate !== undefined && candidate.sha256 === approvable.sha256) return { candidate, marker: '' };
    return notReviewed.has(reviewKeyOf(approvable)) ? { candidate: null, marker: ` (${NOT_REVIEWED_LABEL})` } : null;
  };

  const directives = identifiedDirectivesOf(root, memory).flatMap(({ id, directive }) => {
    const shown = shownAs(id, approvableOf({ kind: 'directive', directive }));
    if (shown === null) return [];
    const label = directive.priority === 'high' ? 'critical' : 'note';
    const entry: RuleEntry = {
      line: `- ${label}${shown.marker}: ${collapse(directive.directive)} [${id}]`,
      idLine: `- [${id}]`,
      candidate: shown.candidate,
    };
    return [{ score: scoreDirective(directive), entry }];
  });

  const notes = identifiedNotesOf(root, memory)
    .filter(({ note }) => note.content.trim() !== '')
    .flatMap(({ id, note, writtenAt }) => {
      const shown = shownAs(id, approvableOf({ kind: 'note', note }));
      if (shown === null) return [];
      const marker = isAutomaticNote(note) ? ` ${AUTOMATIC_LABEL}` : shown.marker;
      const entry: RuleEntry = {
        line: `- note [${note.category}]${marker}: ${collapse(note.content)} [${id}]`,
        idLine: `- [${id}]`,
        candidate: shown.candidate,
      };
      return [{ score: scoreLearning({ ...note, timestamp: writtenAt }, context), entry }];
    });

  return {
    items: [...topOf(directives, MAX_DIRECTIVE_ITEMS), ...topOf(notes, MAX_LEARNING_ITEMS)],
    tail: pendingCorrections > 0 ? `- ${pendingCorrections} corrections await review (not shown)` : null,
  };
}

/**
 * One approved page as a block item: its title (or its id when it has none), its id, and its approved text on one line. The title and
 * the text are cut to the room a line has, so one long page cannot keep the pages after it out of the block.
 */
function pageItem(page: Candidate, mask: (text: string) => string): BlockItem {
  const title = cpSlice(collapse(mask(page.title)), PAGE_TITLE_CHARS);
  const head = `- ${title !== '' ? title : page.id} (${page.id}): `;
  const text = cpSlice(collapse(mask(page.text)), PAGE_LINE_CHARS - charsOf(head));
  return { line: `${head}${text}` };
}

/**
 * Fills the blocks in order. A block that does not use its whole limit passes the rest on, so the next block may take more
 * than its own limit. `placed` holds the items whose line the block text shows.
 */
function packBlocks(blocks: PendingBlock[]): { blocks: MemoryBlock[]; placed: Set<BlockItem> } {
  const texts: MemoryBlock[] = [];
  const placed = new Set<BlockItem>();
  let carry = 0;
  for (const block of blocks) {
    const room = block.limit + carry;
    // selectBlock is the one place that reserves and keeps a trailer line.
    const selected = selectBlock(block.items, room, block.tail ?? undefined);
    const kept = new Set(selected.text.split('\n'));
    // Only a whole line counts as shown: an item that kept just its id line was not shown.
    for (const item of block.items) {
      if (kept.has(item.line)) placed.add(item);
    }
    if (selected.text !== '') texts.push({ kind: block.kind, text: selected.text });
    carry = room - charsOf(selected.text);
  }
  return { blocks: texts, placed };
}

/**
 * The working notes of a session for a compaction start: its entries that the Priority Context does not already show, within the working
 * limit, with a trailer line that counts the entries of other or unknown sessions. Null when there is nothing to show.
 */
function workingNotesOf(directory: string, sessionId: string): string | null {
  const working = sessionWorkingMemory(directory, sessionId);
  if (working === null) return null;
  const priority = getPriorityContext(directory);
  // An entry is already shown when it equals the whole Priority Context or one of its lines. A multi-line entry only matches the whole.
  const wholePriority = priority === null ? '' : collapse(priority);
  const shownLines = new Set((priority ?? '').split('\n').map(collapse).filter(line => line !== ''));
  const isShown = (text: string): boolean => text !== '' && (text === wholePriority || shownLines.has(text));
  const entries = working.entries.filter(entry => !isShown(collapse(entry.content)));
  const trailer = working.others > 0 ? otherSessionsNote(working.others) : undefined;
  return selectBlock(entryItems(entries), START_LIMITS.working, trailer).text || null;
}

/**
 * The memory context of a session start. Without OMC_MEMORY=1, or when the memory location is refused, there are no blocks.
 */
export async function composeMemoryContext(input: MemoryContextInput): Promise<MemoryContext> {
  const env = input.env ?? process.env;
  if (!memorySwitch('memory', env)) return { blocks: [], shown: [], waiting: 0, waitingLine: null, working: null };
  const session = resolveSessionMemoryRoot(input.cwd);
  if (!session.ok) return { blocks: [], shown: [], waiting: 0, waitingLine: null, working: null };
  const root = session.root;
  const now = input.now ?? Date.now();

  const secrets = loadSecretLiterals();
  const mask = (text: string): string => maskMemoryText(text, secrets.literals);
  // After a compaction or a clear the context that showed a page is gone, so the dedupe window holds nothing back.
  const recorded = isAfterClear(input.source) ? emptyState() : readState(root, input.sessionId);
  const attenuated = attenuatedIds(resolveMemoryUtilityRoot(input.cwd), env);
  // One read: the project memory, the approvals and the pages are read once, and the rules, the pages and the count come from it.
  const reading = await startReadingOf(root, now);
  // As the recall does: with an unreadable secret store no page is shown.
  const pages: Candidate[] = secrets.notice
    ? []
    : reading.pages.filter(page => !attenuated.has(page.id) && !dedupedRecently(recorded, page.id, page.sha256));

  // Taking the not-reviewed list writes it, so an off-record session only reads it: it shows the same items and writes nothing.
  const notReviewedReads = { memory: reading.memory, approved: reading.approvals?.project ?? null };
  const notReviewed: EligibleItem[] = offRecordMarkedSync(input.sessionId, env)
    ? await notReviewedItemsReadOnlyOf(root, now, notReviewedReads)
    : await notReviewedItemsOf(root, now, notReviewedReads);
  const rules = rulesOf(
    reading.memory,
    root,
    input.cwd,
    now,
    isTunerOn(input.cwd),
    reading.records,
    new Set(notReviewed.map(item => reviewKeyOf(item.approvable))),
  );
  const pageItems = pages.map(page => pageItem(page, mask));
  const packed = packBlocks([
    { kind: 'rules', items: rules.items, tail: rules.tail, limit: START_LIMITS.rules },
    { kind: 'pages', items: pageItems, tail: null, limit: START_LIMITS.pages },
  ]);
  const shownOf = (candidate: Candidate): ShownPage => ({
    id: candidate.id,
    sha256: candidate.sha256,
    preview: mask(shownTextOf(candidate)),
  });
  // Only an item whose whole line is in a block counts as shown, and only an approved item is recorded.
  const shown: ShownPage[] = [
    ...rules.items.flatMap(item => (item.candidate !== null && packed.placed.has(item) ? [shownOf(item.candidate)] : [])),
    ...pages.flatMap((page, index) => (packed.placed.has(pageItems[index]) ? [shownOf(page)] : [])),
  ];
  const working = input.source === 'compact' ? workingNotesOf(input.cwd, input.sessionId) : null;
  // Without the approvals the approved items were left out, so the count of the waiting items would name the approved ones.
  const waitingLine = reading.approvals === null ? APPROVALS_UNREADABLE_LINE : waitingLineOf(reading.waiting);
  return { blocks: packed.blocks, shown, waiting: reading.waiting, waitingLine, working };
}
