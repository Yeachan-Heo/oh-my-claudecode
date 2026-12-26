/**
 * Per-session state of the recall hook: the items injected in the last turns (dedupe, reminders, summary),
 * the last seen candidates (hints), and the judge breaker and hint budget. One JSON file per session.
 */

import { existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { resolveSessionStatePaths, type SessionStatePaths } from '../../lib/worktree-paths.js';

/** Items injected in the last this many turns are not injected again. */
export const DEDUPE_TURNS = 8;

export interface InjectedRecord {
  /** Turn number of the last injection. */
  turn: number;
  /** sha256 of the text injected, for the change reminder. */
  sha256: string;
  /** The text as it was injected, up to 220 characters. */
  preview: string;
}

export interface RecallState {
  turn: number;
  /** Approved items injected in the last turns: dedupe, reminders and the pre-compaction list. */
  injected: Record<string, InjectedRecord>;
  /** Wiki hits the judge or the reranker chose, injected in the last turns: dedupe and the pre-compaction list only. */
  freeInjected: Record<string, InjectedRecord>;
  /** sha256 of each candidate at the last turn, for the hint. */
  seen: Record<string, string>;
  seenReady: boolean;
  judgeTimeouts: number;
  judgeOffUntil: number;
  /** Epoch ms of accepted hints, the last ten minutes only. */
  hintTimes: number[];
}

export function emptyState(): RecallState {
  return { turn: 0, injected: {}, freeInjected: {}, seen: {}, seenReady: false, judgeTimeouts: 0, judgeOffUntil: 0, hintTimes: [] };
}

function sessionStatePaths(root: string, sessionId: string): SessionStatePaths {
  return resolveSessionStatePaths('memory-recall', sessionId, root, { fileName: 'memory-recall.json' });
}

/** The session-scoped state file of a session. */
export function statePath(root: string, sessionId: string): string {
  return sessionStatePaths(root, sessionId).effectiveWrite;
}

/** The stored state, or an empty one when the file is missing or unreadable. */
export function readState(root: string, sessionId: string): RecallState {
  const path = sessionStatePaths(root, sessionId).effectiveRead;
  if (!existsSync(path)) return emptyState();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RecallState>;
    return { ...emptyState(), ...parsed };
  } catch {
    return emptyState();
  }
}

export function writeState(root: string, sessionId: string, state: RecallState): void {
  const path = sessionStatePaths(root, sessionId).effectiveWrite;
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, JSON.stringify(state));
}

/**
 * Lets the items injected so far be injected again after a compaction removed them: the records leave the dedupe
 * window. They stay, so a later change or removal of such an item is still reported, and the summary still lists it.
 */
export function expireDedupe(root: string, sessionId: string): void {
  if (!existsSync(sessionStatePaths(root, sessionId).effectiveRead)) return;
  const state = readState(root, sessionId);
  const expire = (records: Record<string, InjectedRecord>): Record<string, InjectedRecord> =>
    Object.fromEntries(Object.entries(records).map(([id, record]) => [id, { ...record, turn: Math.min(record.turn, state.turn - DEDUPE_TURNS) }]));
  writeState(root, sessionId, { ...state, injected: expire(state.injected), freeInjected: expire(state.freeInjected) });
}
