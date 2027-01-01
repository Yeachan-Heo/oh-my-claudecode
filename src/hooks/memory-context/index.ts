/**
 * The memory context of a session start: the blocks the start shows, each kept within its character limit (select.ts).
 * In order: the Priority Context of the notepad, the rules (directives and manual notes), the approved pages of the project and
 * of the library, the environment page, and the summary text the caller passes in. Room a block does not use goes to the next one.
 *
 * Pages pass the one consent filter that the recall uses (consentedPagesOf under OMC_MEMORY=1, the recall flag otherwise), so the
 * start and the recall show the same pages. Rules and notes are not gated here yet, as before.
 *
 * Under OMC_MEMORY=1 the start also shares the list of shown pages with the prompts of the session: a page shown within the dedupe
 * window is left out, and the pages the blocks show are recorded only when the caller calls commit() after writing them out.
 */

import { getPriorityContext } from '../notepad/index.js';
import { readPage } from '../wiki/storage.js';
import { resolveSessionMemoryRoot } from '../project-memory/root.js';
import { loadProjectMemory } from '../project-memory/storage.js';
import { isDirectiveActive } from '../project-memory/directive-lifecycle.js';
import type { DirectiveProvisional, UserDirective } from '../project-memory/types.js';
import {
  consentedPagesOf,
  identifiedDirectivesOf,
  loadApprovedCandidates,
  projectRulesOf,
  type Candidate,
} from '../memory-recall/candidates.js';
import { dedupedRecently, recordShownApproved } from '../memory-recall/recall.js';
import { emptyState, readState } from '../memory-recall/state.js';
import { isTunerOn } from '../../features/tuner/state.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { charsOf, selectBlock, type BlockItem } from './select.js';

/** The character limit of each block at a session start. Room a block leaves unused goes to the next block. */
export const START_LIMITS = { priority: 600, rules: 700, approved: 1200, environment: 400, summary: 900 } as const;

/** The kind of a block a start shows: the caller labels each one by it. */
export type MemoryBlockKind = 'priority' | 'rules' | 'pages' | 'environment' | 'summary';

/** The environment page: written from the project scan, so it is shown without approval. */
const ENVIRONMENT_PAGE = 'environment.md';
const ENVIRONMENT_ID = 'wiki:environment';

export interface MemoryContextInput {
  moment: 'start';
  /** The payload's directory: the session memory root and the notepad are resolved from it. */
  cwd: string;
  /** The session whose shown pages are read and, through commit(), recorded. */
  sessionId: string;
  env?: NodeJS.ProcessEnv;
  /** The epoch ms the validity and the ages are judged at. Defaults to now. */
  now?: number;
  /** The summary text of the session, the last block. The caller writes it; this module only limits it. */
  summary?: string;
}

/** A block of the memory context: its kind and its text. */
export interface MemoryBlock {
  kind: MemoryBlockKind;
  text: string;
}

export interface MemoryContext {
  /** The non-empty blocks in order. The caller labels and joins them. */
  blocks: MemoryBlock[];
  /** How many items the blocks left out. Each block that left any out ends with a line that says so. */
  omitted: number;
  /** How many pages wait for consent: servable, but not approved for their current text. Zero without OMC_MEMORY=1. */
  waiting: number;
  /**
   * Records the pages the blocks show as shown, so the prompts of the session do not show them again within the dedupe window.
   * The caller calls it once the blocks are in the hook output; until then nothing is recorded. Records nothing without
   * OMC_MEMORY=1. It may throw on a state file that cannot be written: the caller wraps it like the other hook writes.
   */
  commit: () => void;
}

interface PendingBlock {
  kind: MemoryBlockKind;
  items: BlockItem[];
  limit: number;
}

/** Lines of a text as block items, with the HTML comments removed and blank lines dropped. */
function linesOf(text: string | null | undefined): BlockItem[] {
  return (text ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .map(line => ({ line }));
}

/** A text on one line: its white space runs become one space. */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function ruleItem(rule: Candidate): BlockItem {
  return { line: `- ${collapse(rule.text)} [${rule.id}]`, idLine: `- [${rule.id}]` };
}

/** The label of a directive's priority in the start summary: a high-priority directive is critical. */
function priorityLabelOf(priority: UserDirective['priority']): string {
  return priority === 'high' ? 'critical' : 'note';
}

/**
 * The rules of the project as block items. A directive with a correction waiting from the offline tuner shows the correction,
 * marked (provisional), only while the tuner is on, as the start summary shows it. The count of waiting corrections ends the list
 * with or without the tuner, as the summary does. A rule is matched to its directive by the id of the rule.
 */
async function ruleItemsOf(root: string, now: number, tunerOn: boolean): Promise<BlockItem[]> {
  const rules = await projectRulesOf(root, now);
  const memory = await loadProjectMemory(root);
  const corrections = new Map<string, { priority: UserDirective['priority']; provisional: DirectiveProvisional }>();
  for (const { id, directive } of identifiedDirectivesOf(root, memory)) {
    if (!directive.provisional || directive.conflicted || !isDirectiveActive(directive, now)) continue;
    corrections.set(id, { priority: directive.priority, provisional: directive.provisional });
  }
  let pending = 0;
  for (const directive of memory?.userDirectives ?? []) {
    if (directive.provisional && !directive.conflicted && isDirectiveActive(directive, now)) pending += 1;
  }
  const items: BlockItem[] = rules.map((rule) => {
    const correction = rule.kind === 'directive' ? corrections.get(rule.id) : undefined;
    if (!tunerOn || correction === undefined) return ruleItem(rule);
    return {
      line: `- ${priorityLabelOf(correction.priority)} (provisional): ${collapse(correction.provisional.text)} [${rule.id}]`,
      idLine: `- [${rule.id}]`,
    };
  });
  if (pending > 0) items.push({ line: `- ${pending} corrections await review (used only while the tuner is on)` });
  return items;
}

function pageItem(page: Candidate): BlockItem {
  const name = collapse(page.title) !== '' ? collapse(page.title) : page.id;
  return { line: `- ${name} (${page.id}): ${collapse(page.text)}` };
}

/** The Priority Context of the notepad of `cwd`, or null when it cannot be read: the start goes on without it. */
function priorityOf(cwd: string): string | null {
  try {
    return getPriorityContext(cwd);
  } catch {
    return null;
  }
}

/**
 * Fills the blocks in order. A block that does not use its whole limit passes the rest on, so the next block may take more
 * than its own limit. `placed` holds the items whose line the block text shows.
 */
function packBlocks(blocks: PendingBlock[]): { blocks: MemoryBlock[]; omitted: number; placed: Set<BlockItem> } {
  const texts: MemoryBlock[] = [];
  const placed = new Set<BlockItem>();
  let omitted = 0;
  let carry = 0;
  for (const block of blocks) {
    const room = block.limit + carry;
    const selected = selectBlock(block.items, room);
    omitted += selected.omitted;
    const kept = new Set(selected.text.split('\n'));
    for (const item of block.items) {
      if (kept.has(item.line) || (item.idLine !== undefined && kept.has(item.idLine))) placed.add(item);
    }
    if (selected.text !== '') texts.push({ kind: block.kind, text: selected.text });
    carry = room - charsOf(selected.text);
  }
  return { blocks: texts, omitted, placed };
}

/** The memory context of a session start. A directory whose memory location is refused gets no blocks. */
export async function composeMemoryContext(input: MemoryContextInput): Promise<MemoryContext> {
  const env = input.env ?? process.env;
  const session = resolveSessionMemoryRoot(input.cwd);
  if (!session.ok) return { blocks: [], omitted: 0, waiting: 0, commit: () => {} };
  const root = session.root;
  const now = input.now ?? Date.now();
  const memoryOn = memorySwitch('memory', env);

  const approved = memoryOn
    ? consentedPagesOf(root, now)
    : { pages: (await loadApprovedCandidates(root, now, env)).filter(candidate => candidate.kind === 'wiki'), waiting: 0 };
  // Without OMC_MEMORY=1 no record is read, so no page is left out for having been shown.
  const recorded = memoryOn ? readState(root, input.sessionId) : emptyState();
  const pages = approved.pages.filter(
    page => page.id !== ENVIRONMENT_ID && !dedupedRecently(recorded, page.id, memoryOn ? page.sha256 : undefined),
  );
  const rules = await ruleItemsOf(root, now, isTunerOn(input.cwd));
  const environment = readPage(root, ENVIRONMENT_PAGE);
  const pageItems = pages.map(pageItem);

  const packed = packBlocks([
    { kind: 'priority', items: linesOf(priorityOf(input.cwd)), limit: START_LIMITS.priority },
    { kind: 'rules', items: rules, limit: START_LIMITS.rules },
    { kind: 'pages', items: pageItems, limit: START_LIMITS.approved },
    { kind: 'environment', items: linesOf(environment?.content), limit: START_LIMITS.environment },
    { kind: 'summary', items: linesOf(input.summary), limit: START_LIMITS.summary },
  ]);
  const shownPages = pages.filter((_, index) => packed.placed.has(pageItems[index]));
  return {
    blocks: packed.blocks,
    omitted: packed.omitted,
    waiting: approved.waiting,
    commit: () => {
      if (memoryOn) recordShownApproved(root, input.sessionId, shownPages);
    },
  };
}
