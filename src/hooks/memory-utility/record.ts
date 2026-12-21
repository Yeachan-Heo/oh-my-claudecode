/**
 * Recording of memory utility observations (OMC_MEMORY_UTILITY=1): the recall tools' results and the project's test or
 * lint command after a recall (PostToolUse), the owner's correction of an injected item (UserPromptSubmit) and the
 * owner's verdict (memory_feedback). A row holds memory ids, a label and an evidence tier; no text is stored.
 */

import { randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { appendObservation, observationId } from '../../lib/memory-utility/observations.js';
import { rebuildProjection } from '../../lib/memory-utility/projection.js';
import { OBSERVATION_SCHEMA } from '../../lib/memory-utility/types.js';
import { ensureSessionStateDir, getSessionStateDir } from '../../lib/worktree-paths.js';
import { isUserPrompt } from '../memory-recall/gate.js';
import { readState as readRecallState } from '../memory-recall/state.js';
import { loadProjectMemory } from '../project-memory/storage.js';

export type FeedbackVerdict = 'helpful' | 'harmful' | 'outdated';

export interface PostToolEvent {
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  /** The tool output as text; a structured output as its JSON. */
  responseText: string;
  /** Bash only: the output reports a failure (detectBashFailure in scripts/post-tool-verifier.mjs). */
  bashFailed: boolean;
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
/** A correction in the owner's words (Polish and English). */
const CORRECTION = /nieaktualn|nieprawd|outdated|not (?:true|correct|accurate)|is wrong/i;
/** A verdict names a memory item: a wiki page, a note, a directive or a claim. */
const MEMORY_ITEM_ID = /^(wiki|note|directive|claim):\S+$/;

function emptyUtilityState(): UtilityState {
  return { turn: 0, recallTurn: 0, failing: [], recalled: [] };
}

function statePath(root: string, sessionId: string): string {
  return join(getSessionStateDir(sessionId, root), 'memory-utility.json');
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function readUtilityState(root: string, sessionId: string): UtilityState {
  const path = statePath(root, sessionId);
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
  ensureSessionStateDir(sessionId, root);
  atomicWriteFileSync(statePath(root, sessionId), JSON.stringify(state));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function commandOf(toolInput: unknown): string | null {
  if (typeof toolInput !== 'object' || toolInput === null) return null;
  const command = (toolInput as { command?: unknown }).command;
  return typeof command === 'string' ? command.trim() : null;
}

/** Ids of the memory a recall tool returned: the page it read, the pages a query listed, or the claims it listed. */
function idsOfRecallTool(event: PostToolEvent): string[] {
  const name = event.toolName.match(RECALL_TOOL)?.[1];
  if (name === 'wiki_read') {
    const input = event.toolInput as { id?: unknown; page?: unknown } | null;
    if (typeof input?.id === 'string' && input.id !== '') return [input.id];
    if (typeof input?.page === 'string' && input.page !== '') return [`wiki:${input.page.replace(/\.md$/, '')}`];
    return [];
  }
  if (name === 'wiki_claims') return [...event.responseText.matchAll(/claim:[A-Za-z0-9_-]+/g)].map(match => match[0]);
  return [...event.responseText.matchAll(/\*\*File:\*\* (\S+)\.md\b/g)].map(match => `wiki:${match[1]}`);
}

/** Items the recall hook injected since the state was last counted, from its state file. */
function injectedSince(root: string, sessionId: string, state: UtilityState): string[] {
  const recall = readRecallState(root, sessionId);
  const fresh = Object.entries(recall.injected)
    .filter(([, record]) => record.turn > state.recallTurn)
    .map(([id]) => id);
  state.recallTurn = Math.max(state.recallTurn, recall.turn);
  return fresh;
}

/**
 * One PostToolUse event. The project's test or lint command that fails, then passes after a recall, gives one `set`
 * observation: helpful, from deterministic_effect. Nothing else in a test result is an observation.
 */
export async function recordPostTool(root: string, event: PostToolEvent): Promise<void> {
  const state = readUtilityState(root, event.sessionId);
  state.turn += 1;
  const injected = injectedSince(root, event.sessionId, state);
  if (state.failing.length > 0) {
    const fromTool = RECALL_TOOL.test(event.toolName) ? idsOfRecallTool(event) : [];
    state.recalled = unique([...state.recalled, ...injected, ...fromTool]);
  }

  const command = event.toolName === 'Bash' ? commandOf(event.toolInput) : null;
  if (command !== null && command !== '') {
    const memory = await loadProjectMemory(root);
    const watched = [memory?.build.testCommand, memory?.build.lintCommand].map(value => value?.trim());
    if (watched.includes(command)) {
      if (event.bashFailed) {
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
          rebuildProjection(root);
          state.recalled = [];
        }
      }
    }
  }
  if (state.failing.length === 0) state.recalled = [];
  writeUtilityState(root, event.sessionId, state);
}

/**
 * A reference to an injected item in the prompt: its id as a whole word, or for a wiki page its slug as a whole word.
 * A longer id that starts with the same characters (wiki:deploy-old for wiki:deploy) is a different item.
 */
function pointsAt(prompt: string, id: string): boolean {
  const term = (id.startsWith('wiki:') ? id.slice('wiki:'.length) : id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}_-])${term}($|[^\\p{L}\\p{N}_-])`, 'iu').test(prompt);
}

/**
 * A user prompt that corrects an item injected in this session and names it: one harmful owner_correction on that
 * item. A correction that names no injected item records nothing.
 */
export function recordOwnerCorrection(root: string, input: { sessionId: string; prompt: string }): void {
  if (!isUserPrompt(input.prompt) || !CORRECTION.test(input.prompt)) return;
  const recall = readRecallState(root, input.sessionId);
  const pointed = Object.keys(recall.injected).filter(id => pointsAt(input.prompt, id));
  for (const id of pointed) {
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
  if (pointed.length > 0) rebuildProjection(root);
}

/** The owner's verdict on one memory item, from memory_feedback. `outdated` counts as harmful. */
export function recordFeedback(root: string, feedback: { id: string; verdict: FeedbackVerdict }): void {
  if (!MEMORY_ITEM_ID.test(feedback.id)) {
    throw new Error('id must be a memory item id: wiki:, note:, directive: or claim: followed by the id');
  }
  appendObservation(root, {
    schema: OBSERVATION_SCHEMA,
    observation_id: observationId(['feedback', randomUUID()]),
    scope: 'item',
    memory_ids: [feedback.id],
    label: feedback.verdict === 'helpful' ? 'helpful' : 'harmful',
    evidence: 'owner_correction',
    created_at: new Date().toISOString(),
  });
  rebuildProjection(root);
}
