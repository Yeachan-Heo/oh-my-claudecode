/**
 * Recording of memory utility observations (OMC_MEMORY_UTILITY=1): the recall tools' results and the project's test or
 * lint command after a recall (PostToolUse), the owner's correction of an injected item (UserPromptSubmit) and the
 * owner's verdict (memory_feedback). A row holds memory ids, a label and an evidence tier; no text is stored.
 */

import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname } from 'path';
import { parseEntryRef } from '../../features/memory/entry-ref.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { withFileLock } from '../../lib/file-lock.js';
import { appendObservation, observationId } from '../../lib/memory-utility/observations.js';
import { rebuildProjection } from '../../lib/memory-utility/projection.js';
import { OBSERVATION_SCHEMA } from '../../lib/memory-utility/types.js';
import { memoryStateRoot } from '../../lib/memory-location.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import { userPromptWords } from '../memory-recall/gate.js';
import { readState as readRecallState } from '../memory-recall/state.js';
import { loadProjectMemory } from '../project-memory/storage.js';
import { readPage, resolvePageReference } from '../wiki/storage.js';

export type FeedbackVerdict = 'helpful' | 'harmful' | 'outdated';

/** What a Bash run tells the observations: it passed, it failed, or it has no verdict yet (interrupted, or in the background). */
export type BashOutcome = 'passed' | 'failed' | 'inconclusive';

export interface PostToolEvent {
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  /** The tool output as text; a structured output as its JSON. */
  responseText: string;
  /** Bash only; other tools pass 'inconclusive'. */
  bashOutcome: BashOutcome;
}

/** What happened since the first failing command: the commands that failed, and the memory ids recalled after that. */
interface UtilityState {
  /** Events seen in the session; part of the observation id. */
  turn: number;
  /** Turn of the recall state that was counted last. */
  recallTurn: number;
  failing: string[];
  recalled: string[];
}

/** A recall tool, with or without its MCP prefix. */
const RECALL_TOOL = /(?:^|__)(wiki_read|wiki_query|wiki_claims)$/;
/**
 * A correction in the owner's words (Polish and English). A word that only starts like one (nieprawdopodobne) is not.
 */
const CORRECTION = /nieaktualn\p{L}*|nieprawd(?:a(?!\p{L})|ziw\p{L}*)|outdated|not (?:true|correct|accurate)|is wrong/iu;
/** A verdict names a memory item: a wiki page, a note, a directive or a claim. */
const MEMORY_ITEM_ID = /^(wiki|note|directive|claim):\S+$/;
const FEEDBACK_VERDICTS: readonly string[] = ['helpful', 'harmful', 'outdated'];
/** A character that ends a word: anything but a letter, a digit, an underscore or a hyphen. */
const EDGE = '[^\\p{L}\\p{N}_-]';
const COPULA = '(?:jest|są|sa|is|are|to|be)';
/** A sentence that asks: a question mark, or czy, if, whether. A question names an item without correcting it. */
const QUESTION = new RegExp(`\\?|(?:^|${EDGE})(?:czy|if|whether)(?=$|${EDGE})`, 'iu');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function emptyUtilityState(): UtilityState {
  return { turn: 0, recallTurn: 0, failing: [], recalled: [] };
}

function statePaths(root: string, sessionId: string) {
  return resolveSessionStatePaths('memory-utility', sessionId, root, { fileName: 'memory-utility.json', omcRoot: memoryStateRoot(root) });
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function readUtilityState(root: string, sessionId: string): UtilityState {
  const path = statePaths(root, sessionId).effectiveRead;
  if (!existsSync(path)) return emptyUtilityState();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<UtilityState>;
    return {
      turn: typeof parsed.turn === 'number' ? parsed.turn : 0,
      recallTurn: typeof parsed.recallTurn === 'number' ? parsed.recallTurn : 0,
      failing: stringsOf(parsed.failing),
      recalled: stringsOf(parsed.recalled),
    };
  } catch {
    return emptyUtilityState();
  }
}

function writeUtilityState(root: string, sessionId: string, state: UtilityState): void {
  const path = statePaths(root, sessionId).effectiveWrite;
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, JSON.stringify(state));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function commandOf(toolInput: unknown): string | null {
  if (!isRecord(toolInput)) return null;
  const command = toolInput.command;
  return typeof command === 'string' ? command.trim() : null;
}

/**
 * The memory item a text names. A ref that recall_search prints is read to its item: `project:<slug>` is the wiki page `wiki:<slug>`,
 * `library:<slug>` is `global:<slug>`, and `note:` and `directive:` keep their ids. Any other text is kept as given.
 */
export function memoryItemIdOf(text: string): string {
  const ref = parseEntryRef(text);
  if (ref === null) return text;
  switch (ref.kind) {
    case 'project':
      return `wiki:${ref.slug}`;
    case 'library':
      return `global:${ref.slug}`;
    case 'note':
      return `note:${ref.id}`;
    case 'directive':
      return `directive:${ref.id}`;
    default:
      return text;
  }
}

/** A wiki page is named by its slug: `wiki:deploy.md` is the same item as `wiki:deploy`. */
function normalizeItemId(id: string): string {
  const item = memoryItemIdOf(id);
  return item.startsWith('wiki:') ? item.replace(/\.md$/, '') : item;
}

/** The text parts of a tool output: an MCP content array holds them as text blocks; a plain output is one part. */
function textPartsOf(responseText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    return [responseText];
  }
  const blocks: unknown = Array.isArray(parsed) ? parsed : isRecord(parsed) ? parsed.content : undefined;
  if (!Array.isArray(blocks)) return [responseText];
  return blocks.flatMap((block: unknown) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []));
}

/** The claims a wiki_claims result names: `claims[].matchedClaimId`, as `claim:<id>`. */
function claimIdsOf(responseText: string): string[] {
  return textPartsOf(responseText).flatMap(part => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(part);
    } catch {
      return [];
    }
    const claims = isRecord(parsed) ? parsed.claims : undefined;
    if (!Array.isArray(claims)) return [];
    return claims.flatMap((claim: unknown) => (
      isRecord(claim) && typeof claim.matchedClaimId === 'string' && claim.matchedClaimId !== ''
        ? [`claim:${claim.matchedClaimId}`]
        : []
    ));
  });
}

/** The public ids (`**Id:**`) of the memory items a wiki_query result named, or the file-based ids of legacy results. */
function queryIdsOf(responseText: string): string[] {
  const parts = textPartsOf(responseText);
  const ids = parts.flatMap(part => [...part.matchAll(/\*\*Id:\*\*\s+(\S+)/g)].map(match => normalizeItemId(match[1])));
  if (ids.length > 0) return unique(ids);
  return parts.flatMap(part => [...part.matchAll(/\*\*File:\*\*\s+(\S+)\.md\b/g)].map(match => `wiki:${match[1]}`));
}

/** Ids of the memory a recall tool returned: the page it read, the pages a query listed, or the claims it listed. */
function idsOfRecallTool(event: PostToolEvent, wikiRoot: string): string[] {
  const name = event.toolName.match(RECALL_TOOL)?.[1];
  if (name === 'wiki_read') {
    const input = isRecord(event.toolInput) ? event.toolInput : {};
    if (typeof input.id === 'string' && input.id !== '') {
      const id = memoryItemIdOf(input.id);
      if (!id.startsWith('wiki:')) return [normalizeItemId(input.id)];
      const page = id.slice('wiki:'.length);
      if (page !== '') return [normalizeItemId(`wiki:${resolvePageReference(wikiRoot, page)}`)];
    }
    if (typeof input.page === 'string' && input.page !== '') {
      return [normalizeItemId(`wiki:${resolvePageReference(wikiRoot, input.page)}`)];
    }
    return [];
  }
  if (name === 'wiki_claims') return claimIdsOf(event.responseText);
  return queryIdsOf(event.responseText);
}

/** Items the recall hook injected (approved, or chosen by the judge or the reranker) since the state was last counted. */
function recalledSince(recallRoot: string, sessionId: string, state: UtilityState): string[] {
  const recall = readRecallState(recallRoot, sessionId);
  const fresh = [...Object.entries(recall.injected), ...Object.entries(recall.freeInjected)]
    .filter(([, record]) => record.turn > state.recallTurn)
    .map(([id]) => id);
  state.recallTurn = Math.max(state.recallTurn, recall.turn);
  return unique(fresh);
}

async function watchedCommands(recallRoot: string): Promise<string[]> {
  const memory = await loadProjectMemory(recallRoot);
  return [memory?.build.testCommand, memory?.build.lintCommand].flatMap(value => (value?.trim() ? [value.trim()] : []));
}

/** Writes the copy of the projection. The row is stored already; a busy lock leaves the copy to the next row. */
function rebuildCopy(root: string): void {
  try {
    rebuildProjection(root);
  } catch {
    // The rows are the record; the reducer reads them, not the copy.
  }
}

/**
 * One PostToolUse event. The project's test or lint command that fails, then passes after a recall, gives one `set`
 * observation: helpful, from deterministic_effect. A run with no verdict (interrupted, or in the background) is neither.
 * `root` is the memory utility root, where the observations go; `recallRoot` is the session memory root of
 * resolveSessionMemoryRoot(cwd), where the recall state and the project memory are read.
 */
export async function recordPostTool(root: string, recallRoot: string, event: PostToolEvent): Promise<void> {
  const command = event.toolName === 'Bash' ? commandOf(event.toolInput) : null;
  const paths = statePaths(root, event.sessionId);
  mkdirSync(dirname(paths.effectiveWrite), { recursive: true });
  // The lock is taken before the asynchronous project-memory read: concurrent hook calls then run in arrival order,
  // and a later observation cannot pass an earlier one that is still waiting for its watched commands.
  return withFileLock(`${paths.effectiveWrite}.lock`, async () => {
    const watched = command ? await watchedCommands(recallRoot) : [];
    const state = readUtilityState(root, event.sessionId);
    state.turn += 1;
    const fresh = recalledSince(recallRoot, event.sessionId, state);
    if (state.failing.length > 0) {
      const fromTool = RECALL_TOOL.test(event.toolName) ? idsOfRecallTool(event, root) : [];
      state.recalled = unique([...state.recalled, ...fresh, ...fromTool]);
    }
    if (command !== null && watched.includes(command) && event.bashOutcome !== 'inconclusive') {
      if (event.bashOutcome === 'failed') {
        if (!state.failing.includes(command)) state.failing.push(command);
      } else if (state.failing.includes(command)) {
        state.failing = state.failing.filter(failing => failing !== command);
        if (state.recalled.length > 0) {
          const memoryIds = [...state.recalled].sort();
          appendObservation(root, {
            schema: OBSERVATION_SCHEMA,
            observation_id: observationId([event.sessionId, state.turn, memoryIds, 'pass']),
            scope: 'set',
            memory_ids: memoryIds,
            label: 'helpful',
            evidence: 'deterministic_effect',
            created_at: new Date().toISOString(),
          });
          state.recalled = [];
          rebuildCopy(root);
        }
      }
    }
    if (state.failing.length === 0) state.recalled = [];
    writeUtilityState(root, event.sessionId, state);
  }, { timeoutMs: 2000 });
}

/**
 * Whether a prompt corrects an injected item: its full id (wiki:deploy) in a stating sentence with a correction phrase,
 * or for a wiki page its slug as the subject of a sentence with a correction phrase ("deploy jest nieaktualne", "strona
 * deploy jest nieaktualna"). A slug inside another phrase ("the unit test is wrong") names nothing, and a question never
 * corrects. Every name is a whole word.
 */
function namesItem(prompt: string, id: string): boolean {
  const named = new RegExp(`(?:^|${EDGE})${escapeRegExp(id)}(?=$|${EDGE})`, 'iu');
  const slugSubject = id.startsWith('wiki:')
    ? new RegExp(`^\\s*(?:(?:strona|wiki|notatka)\\s+)?${escapeRegExp(id.slice('wiki:'.length))}(?:\\s+${COPULA})?\\s+(?:${CORRECTION.source})`, 'iu')
    : null;
  // A split point after each mark keeps the mark in its sentence, so a question is recognised by its question mark.
  return prompt.split(/(?<=[.!?;\n])/).some(sentence => !QUESTION.test(sentence) &&
    ((named.test(sentence) && CORRECTION.test(sentence)) || (slugSubject?.test(sentence) ?? false)));
}

/**
 * A user prompt that corrects an item injected in this session and names it: one harmful owner_correction on that
 * item. An item the judge or the reranker chose counts as injected too. A correction that names no injected item
 * records nothing.
 */
export function recordOwnerCorrection(root: string, recallRoot: string, input: { sessionId: string; prompt: string }): void {
  const words = userPromptWords(input.prompt);
  if (words === null || !CORRECTION.test(words)) return;
  const recall = readRecallState(recallRoot, input.sessionId);
  const injectedIds = unique([...Object.keys(recall.injected), ...Object.keys(recall.freeInjected)]);
  const named = injectedIds.filter(id => namesItem(words, id));
  for (const id of named) {
    appendObservation(root, {
      schema: OBSERVATION_SCHEMA,
      observation_id: observationId([input.sessionId, recall.turn, id, 'correction']),
      scope: 'item',
      memory_ids: [id],
      label: 'harmful',
      evidence: 'owner_correction',
      created_at: new Date().toISOString(),
    });
  }
  if (named.length > 0) rebuildCopy(root);
}

/** The owner's verdict on one memory item, from memory_feedback. `outdated` counts as harmful. */
export function recordFeedback(root: string, feedback: { id: string; verdict: FeedbackVerdict }): void {
  if (!FEEDBACK_VERDICTS.includes(feedback.verdict)) throw new Error('verdict must be helpful, harmful or outdated');
  const id = normalizeItemId(feedback.id);
  if (!MEMORY_ITEM_ID.test(id)) {
    throw new Error('id must be a memory item id: wiki:, note:, directive: or claim: followed by the id');
  }
  if (id.startsWith('wiki:') && !readPage(root, `${id.slice('wiki:'.length)}.md`)) {
    throw new Error(`no wiki page for ${id}`);
  }
  appendObservation(root, {
    schema: OBSERVATION_SCHEMA,
    observation_id: observationId(['feedback', randomUUID()]),
    scope: 'item',
    memory_ids: [id],
    label: feedback.verdict === 'helpful' ? 'helpful' : 'harmful',
    evidence: 'owner_correction',
    created_at: new Date().toISOString(),
  });
  rebuildCopy(root);
}
