/**
 * Per-session state of the recall hook: the items injected in the last turns (dedupe, reminders, summary),
 * the last seen candidates (hints), and the judge breaker and hint budget. One JSON file per session.
 */

import { existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { memoryStateRoot } from '../../lib/memory-location.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import { getGlobalWikiDir } from '../../utils/paths.js';

/** Items injected in the last this many turns are not injected again. */
export const DEDUPE_TURNS = 8;

export interface InjectedRecord {
  /** Turn number of the last showing, by a prompt or by the session start. */
  turn: number;
  /** sha256 of the text injected, for the change reminder. */
  sha256: string;
  /** The text as it was injected, up to 220 characters. */
  preview: string;
  /**
   * Set on a record that a session start after a compaction wrote. The next compaction keeps the record in the dedupe window, but only
   * while no prompt has run since that start; then the mark is removed, so the first prompt after the compaction does not repeat the item.
   */
  moment?: 'after-compact';
}

export interface RecallState {
  turn: number;
  /** Approved items shown in the last turns, by a prompt or by the session start: dedupe, reminders and the pre-compaction list. */
  injected: Record<string, InjectedRecord>;
  /** Wiki hits the judge or the reranker chose, injected in the last turns: dedupe and the pre-compaction list only. */
  freeInjected: Record<string, InjectedRecord>;
  /** Wiki titles shown as pointers (the local gate), id to the turn shown: dedupe only, never injected content. */
  pointed: Record<string, number>;
  /** sha256 of each candidate at the last turn, for the hint. */
  seen: Record<string, string>;
  seenReady: boolean;
  judgeTimeouts: number;
  judgeOffUntil: number;
  /** Epoch ms of accepted hints, the last ten minutes only. */
  hintTimes: number[];
}

export function emptyState(): RecallState {
  return { turn: 0, injected: {}, freeInjected: {}, pointed: {}, seen: {}, seenReady: false, judgeTimeouts: 0, judgeOffUntil: 0, hintTimes: [] };
}

/**
 * The state file of a session, resolved through the canonical session-state path helper. A null root is a directory in no project:
 * its state is kept in the library's own folder, global-memory/state.
 */
function statePaths(root: string | null, sessionId: string) {
  const omcRoot = root === null ? dirname(getGlobalWikiDir()) : memoryStateRoot(root);
  return resolveSessionStatePaths('memory-recall', sessionId, undefined, { fileName: 'memory-recall.json', omcRoot });
}

/** The stored state, or an empty one when the file is missing or unreadable. */
export function readState(root: string | null, sessionId: string): RecallState {
  const path = statePaths(root, sessionId).effectiveRead;
  if (!existsSync(path)) return emptyState();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RecallState>;
    return { ...emptyState(), ...parsed };
  } catch {
    return emptyState();
  }
}

export function writeState(root: string | null, sessionId: string, state: RecallState): void {
  const path = statePaths(root, sessionId).effectiveWrite;
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, JSON.stringify(state));
}

/**
 * Lets the items injected so far be injected again after a compaction removed them: the records leave the dedupe
 * window. They stay, so a later change or removal of such an item is still reported, and the summary still lists it.
 * A record marked `after-compact` stays in the window through this one compaction when no prompt has run since the start that wrote it.
 * Every record loses the mark.
 */
export function expireDedupe(root: string, sessionId: string): void {
  if (!existsSync(statePaths(root, sessionId).effectiveRead)) return;
  const state = readState(root, sessionId);
  const expire = (records: Record<string, InjectedRecord>): Record<string, InjectedRecord> =>
    Object.fromEntries(Object.entries(records).map(([id, record]) => {
      const { moment, ...kept } = record;
      const held = moment !== undefined && record.turn === state.turn;
      return [id, held ? kept : { ...kept, turn: Math.min(record.turn, state.turn - DEDUPE_TURNS) }];
    }));
  const pointed = Object.fromEntries(
    Object.entries(state.pointed).map(([id, turn]) => [id, Math.min(turn, state.turn - DEDUPE_TURNS)]),
  );
  writeState(root, sessionId, { ...state, injected: expire(state.injected), freeInjected: expire(state.freeInjected), pointed });
}
