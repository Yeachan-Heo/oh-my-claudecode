/**
 * The memory context of a session start under OMC_MEMORY=1: the rules (project directives and manual notes) and the approved pages.
 * The Priority Context of the notepad, the environment page and the summary are not part of it: the start shows those itself.
 *
 * Rules are chosen the way the project summary chooses them (project-memory/formatter.ts). Pages pass the consent filter the recall
 * uses (consentedPagesOf), the memory utility attenuation, and the secret gate and masking of the recall. Each block is kept within
 * its character limit (select.ts). Without OMC_MEMORY=1 nothing is returned.
 *
 * The module records nothing: the caller records the pages it wrote out with commitSessionStartMemory (memory-recall/bridge.ts).
 */

import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { loadSecretLiterals } from '../../../scripts/lib/secret-literals.mjs';
import { isTunerOn } from '../../features/tuner/state.js';
import { consentedPagesOf, identifiedDirectivesOf, memoryMtimeOf, type Candidate } from '../memory-recall/candidates.js';
import { cpSlice } from '../memory-recall/format.js';
import { maskMemoryText } from '../memory-recall/gate.js';
import { attenuatedIds, dedupedRecently, type ShownPage } from '../memory-recall/recall.js';
import { emptyState, readState } from '../memory-recall/state.js';
import { MAX_DIRECTIVE_ITEMS, MAX_LEARNING_ITEMS, scoreDirective, scoreLearning } from '../project-memory/formatter.js';
import { hotPathScopeOf } from '../project-memory/hot-path-tracker.js';
import { isDirectiveActive } from '../project-memory/directive-lifecycle.js';
import { resolveMemoryUtilityRoot, resolveSessionMemoryRoot } from '../project-memory/root.js';
import { loadProjectMemory } from '../project-memory/storage.js';
import type { CustomNote, ProjectMemoryContext } from '../project-memory/types.js';
import { publicMemoryItemId } from '../wiki/memory-index.js';
import { charsOf, selectBlock, type BlockItem } from './select.js';

/** The character limit of each block at a session start. Room a block leaves unused goes to the next block. */
export const START_LIMITS = { rules: 700, pages: 1200 } as const;

/** The most characters of one approved page line: a line that long fits the pages block with room left for its count line. */
const PAGE_LINE_CHARS = START_LIMITS.pages - 100;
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
  /** The session whose dedupe window the pages are checked against. */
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
  /** The pages the blocks show. The caller records them with commitSessionStartMemory once the blocks are written out. */
  shown: ShownPage[];
  /** The project and library pages whose current text has no approval. Only the count: no title is given. */
  waiting: number;
}

interface PendingBlock {
  kind: MemoryBlockKind;
  items: BlockItem[];
  /** A line that keeps its place at the end of the block and is not counted among the items left out. */
  tail: string | null;
  limit: number;
}

interface Rules {
  items: BlockItem[];
  tail: string | null;
}

/** A text on one line: its white space runs become one space. */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The rules of the project, chosen as the project summary chooses them: the highest ranked active directives (critical first, then the
 * newest) and the highest ranked manual notes, at most three of each. A conflicted item is shown, as the project summary shows it.
 * A directive with a correction waiting from the offline tuner shows the correction, marked, only while the tuner is on.
 */
async function rulesOf(root: string, cwd: string, now: number, tunerOn: boolean): Promise<Rules> {
  const memory = await loadProjectMemory(root);
  if (memory === null) return { items: [], tail: null };

  const directives = identifiedDirectivesOf(root, memory).filter(({ directive }) => isDirectiveActive(directive, now));
  const pendingCorrections = directives.filter(({ directive }) => directive.provisional !== undefined).length;
  const context: ProjectMemoryContext = { workingDirectory: hotPathScopeOf(root, cwd), now, tunerOn };

  const directiveItems = [...directives]
    .sort((a, b) => scoreDirective(b.directive) - scoreDirective(a.directive))
    .slice(0, MAX_DIRECTIVE_ITEMS)
    .map(({ id, directive }) => {
      const label = directive.priority === 'high' ? 'critical' : 'note';
      const correction = tunerOn && directive.provisional !== undefined ? directive.provisional.text : null;
      const marker = correction === null ? '' : ' (provisional)';
      return { line: `- ${label}${marker}: ${collapse(correction ?? directive.directive)} [${id}]`, idLine: `- [${id}]` };
    });

  const mtime = memoryMtimeOf(root);
  const seenNoteIds = new Set<string>();
  const notes: Array<{ id: string; note: CustomNote }> = [];
  (memory.customNotes ?? []).forEach((note, index) => {
    if (typeof note.content !== 'string') return;
    const writtenAt = typeof note.timestamp === 'number' ? note.timestamp : mtime;
    const id = publicMemoryItemId(seenNoteIds, 'note', writtenAt, index);
    if (note.content.trim() === '') return;
    notes.push({ id, note: { ...note, timestamp: writtenAt } });
  });
  const noteItems = notes
    .sort((a, b) => scoreLearning(b.note, context) - scoreLearning(a.note, context))
    .slice(0, MAX_LEARNING_ITEMS)
    .map(({ id, note }) => ({ line: `- note [${note.category}]: ${collapse(note.content)} [${id}]`, idLine: `- [${id}]` }));

  return {
    items: [...directiveItems, ...noteItems],
    tail: pendingCorrections > 0 ? `- ${pendingCorrections} corrections await review (used only while the tuner is on)` : null,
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
    const tail = block.tail ?? '';
    const selected = selectBlock(block.items, tail === '' ? room : room - charsOf(tail) - 1);
    const kept = new Set(selected.text.split('\n'));
    for (const item of block.items) {
      if (kept.has(item.line) || (item.idLine !== undefined && kept.has(item.idLine))) placed.add(item);
    }
    const text = [selected.text, tail].filter(part => part !== '').join('\n');
    if (text !== '') texts.push({ kind: block.kind, text });
    carry = room - charsOf(text);
  }
  return { blocks: texts, placed };
}

/**
 * The memory context of a session start. Without OMC_MEMORY=1, or when the memory location is refused, there are no blocks.
 */
export async function composeMemoryContext(input: MemoryContextInput): Promise<MemoryContext> {
  const env = input.env ?? process.env;
  if (!memorySwitch('memory', env)) return { blocks: [], shown: [], waiting: 0 };
  const session = resolveSessionMemoryRoot(input.cwd);
  if (!session.ok) return { blocks: [], shown: [], waiting: 0 };
  const root = session.root;
  const now = input.now ?? Date.now();

  const secrets = loadSecretLiterals();
  const mask = (text: string): string => maskMemoryText(text, secrets.literals);
  // After a compaction or a clear the context that showed a page is gone, so the dedupe window holds nothing back.
  const recorded = isAfterClear(input.source) ? emptyState() : readState(root, input.sessionId);
  const attenuated = attenuatedIds(resolveMemoryUtilityRoot(input.cwd), env);
  const consented = consentedPagesOf(root, now);
  // As the recall does: with an unreadable secret store no page is shown.
  const pages: Candidate[] = secrets.notice
    ? []
    : consented.pages.filter(page => !attenuated.has(page.id) && !dedupedRecently(recorded, page.id, page.sha256));

  const rules = await rulesOf(root, input.cwd, now, isTunerOn(input.cwd));
  const pageItems = pages.map(page => pageItem(page, mask));
  const packed = packBlocks([
    { kind: 'rules', items: rules.items, tail: rules.tail, limit: START_LIMITS.rules },
    { kind: 'pages', items: pageItems, tail: null, limit: START_LIMITS.pages },
  ]);
  const shown = pages
    .filter((_, index) => packed.placed.has(pageItems[index]))
    .map(page => ({ id: page.id, sha256: page.sha256 }));
  return { blocks: packed.blocks, shown, waiting: consented.waiting };
}
