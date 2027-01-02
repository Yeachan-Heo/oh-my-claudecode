import { open } from 'node:fs/promises';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { readCodexRolloutTail, type CodexRolloutTail } from './codex-rollout-tail.js';
import { absPath, assertTeamStatePathSafe, TeamPaths } from './state-paths.js';
import { readWorkerConversation } from './worker-conversation.js';

export type ProviderStateKind = 'working' | 'waiting' | 'idle' | 'failed';
export type ProviderStateSource = 'hook' | 'rollout' | 'acp';

/** One worker's provider state, as the provider itself reports it in `provider-state.json`. */
export interface ProviderStateRecord {
  schema_version: 1;
  provider: string;
  source: ProviderStateSource;
  launch_attempt_id: string;
  state: ProviderStateKind;
  reason?: string;
  turn_id?: string;
  session_id?: string;
  transcript_path?: string;
  updated_at: string;
}

/** A `working` record older than this is no longer trusted while the pane is idle. */
export const PROVIDER_STATE_STALE_MS = 10 * 60_000;

const PROVIDER_STATE_MAX_BYTES = 16 * 1024;
const PROVIDER_STATE_MAX_FUTURE_MS = 60_000;
const PROVIDER_STATE_KINDS: readonly ProviderStateKind[] = ['working', 'waiting', 'idle', 'failed'];
const PROVIDER_STATE_SOURCES: readonly ProviderStateSource[] = ['hook', 'rollout', 'acp'];
const PROVIDER_STATE_REASON = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Read a worker's provider state for the given launch attempt. Returns null for
 * anything that is not a current, well-formed record; it never throws and never writes.
 * A Codex worker's hook record is completed from its conversation's rollout: the rollout's turn decides
 * when it ends, and a worker without a hook record gets its state from the rollout alone (source "rollout").
 */
export async function readProviderState(
  teamName: string,
  workerName: string,
  cwd: string,
  launchAttemptId: string | undefined,
): Promise<ProviderStateRecord | null> {
  if (!launchAttemptId) return null;
  try {
    await assertTeamStatePathSafe(cwd, TeamPaths.providerState(teamName, workerName));
  } catch {
    return null;
  }
  const hook = await readHookRecord(teamName, workerName, cwd, launchAttemptId);
  // Only a Codex worker's record can be completed from its rollout; the other records stand as the provider wrote them.
  if (hook !== null && (hook.source === 'acp' || hook.provider !== 'codex')) return hook;
  const transcriptPath = hook?.transcript_path ?? (await conversationTranscriptPath(teamName, workerName, cwd, launchAttemptId));
  if (transcriptPath === null) return hook;
  const turn = readTurnWithinLimit(transcriptPath, Date.now());
  return mergeProviderState(hook, turn, transcriptPath, launchAttemptId);
}

/** Read at most one byte past the cap, so a larger file is refused without being read whole. */
async function readBoundedText(path: string): Promise<string | null> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(PROVIDER_STATE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > PROVIDER_STATE_MAX_BYTES ? null : buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function parseRecord(raw: unknown, launchAttemptId: string, nowMs: number): ProviderStateRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.schema_version !== 1) return null;
  if (typeof value.provider !== 'string') return null;
  if (!PROVIDER_STATE_SOURCES.includes(value.source as ProviderStateSource)) return null;
  if (value.launch_attempt_id !== launchAttemptId) return null;
  if (!PROVIDER_STATE_KINDS.includes(value.state as ProviderStateKind)) return null;
  if (typeof value.updated_at !== 'string') return null;
  const updatedMs = Date.parse(value.updated_at);
  if (!Number.isFinite(updatedMs) || updatedMs > nowMs + PROVIDER_STATE_MAX_FUTURE_MS) return null;

  const record: ProviderStateRecord = {
    schema_version: 1,
    provider: value.provider,
    source: value.source as ProviderStateSource,
    launch_attempt_id: launchAttemptId,
    state: value.state as ProviderStateKind,
    updated_at: value.updated_at,
  };
  // A malformed reason is dropped; the rest of the record still counts.
  if (typeof value.reason === 'string' && PROVIDER_STATE_REASON.test(value.reason)) record.reason = value.reason;
  if (typeof value.turn_id === 'string') record.turn_id = value.turn_id;
  if (typeof value.session_id === 'string') record.session_id = value.session_id;
  if (typeof value.transcript_path === 'string') record.transcript_path = value.transcript_path;
  return record;
}

/** The hook's record for the launch attempt; null when there is none, it cannot be read, or it is not current. */
async function readHookRecord(
  teamName: string,
  workerName: string,
  cwd: string,
  launchAttemptId: string,
): Promise<ProviderStateRecord | null> {
  try {
    const text = await readBoundedText(absPath(cwd, TeamPaths.providerState(teamName, workerName)));
    return text === null ? null : parseRecord(JSON.parse(text), launchAttemptId, Date.now());
  } catch {
    return null;
  }
}

/** The Codex rollout of the worker's recorded conversation, when that record belongs to this launch attempt. */
async function conversationTranscriptPath(
  teamName: string,
  workerName: string,
  cwd: string,
  launchAttemptId: string,
): Promise<string | null> {
  try {
    const conversation = await readWorkerConversation(teamName, workerName, cwd);
    return conversation?.provider === 'codex' && conversation.launch_attempt_id === launchAttemptId
      ? conversation.transcript_path
      : null;
  } catch {
    return null;
  }
}

/** The rollout's turn, unless its time is further ahead than a record may be. */
function readTurnWithinLimit(path: string, nowMs: number): CodexTurn | null {
  const turn = readCodexTurn(path);
  return turn === null || Date.parse(turn.updated_at) > nowMs + PROVIDER_STATE_MAX_FUTURE_MS ? null : turn;
}

/**
 * Combine the hook's record with the rollout's turn. A turn the rollout ends wins over the hook's record of that turn.
 * A turn the rollout still shows running keeps the hook's record, dated by the newer of the two. Another turn: the newer one wins.
 */
function mergeProviderState(
  hook: ProviderStateRecord | null,
  turn: CodexTurn | null,
  transcriptPath: string,
  launchAttemptId: string,
): ProviderStateRecord | null {
  if (turn === null) return hook;
  const rollout = rolloutRecord(turn, transcriptPath, launchAttemptId);
  if (hook === null) return rollout;
  // A turn without an id, on either side, cannot be told apart from the other record's turn.
  const sameTurn = hook.turn_id === undefined || turn.turn_id === undefined || hook.turn_id === turn.turn_id;
  const turnIsNewer = Date.parse(turn.updated_at) > Date.parse(hook.updated_at);
  if (!sameTurn) return turnIsNewer ? rollout : hook;
  if (turn.state !== 'working') return rollout;
  if (hook.state !== 'working') return hook;
  return { ...hook, updated_at: turnIsNewer ? turn.updated_at : hook.updated_at };
}

function rolloutRecord(turn: CodexTurn, transcriptPath: string, launchAttemptId: string): ProviderStateRecord {
  const record: ProviderStateRecord = {
    schema_version: 1,
    provider: 'codex',
    source: 'rollout',
    launch_attempt_id: launchAttemptId,
    state: turn.state,
    updated_at: turn.updated_at,
    transcript_path: transcriptPath,
  };
  if (turn.reason !== undefined) record.reason = turn.reason;
  if (turn.turn_id !== undefined) record.turn_id = turn.turn_id;
  return record;
}

/** A Codex turn as its rollout states it. */
interface CodexTurn {
  state: 'working' | 'idle' | 'failed';
  reason?: string;
  turn_id?: string;
  updated_at: string;
}

/**
 * The turn a Codex rollout is in, read through the shared rollout reader. A running turn is dated by the newest record
 * read; an ended turn by its own record. Without either, the file's mtime stands in. Never throws, never writes.
 */
function readCodexTurn(path: string): CodexTurn | null {
  const tail = readCodexRolloutTail(path);
  return tail === null ? null : turnOf(tail);
}

/** A rollout's end as a Codex turn: an aborted turn is idle, a failed one keeps its error (or a generic one). */
function turnOf(tail: CodexRolloutTail): CodexTurn | null {
  if (tail.state === null) return tail.truncated ? turnRecord('working', undefined, null, tail.lastAt ?? tail.mtime) : null;
  if (tail.state === 'running') return turnRecord('working', undefined, tail.turnId, tail.lastAt ?? tail.mtime);
  const updatedAt = tail.at ?? tail.mtime;
  if (tail.state === 'completed') return turnRecord('idle', undefined, tail.turnId, updatedAt);
  if (tail.state === 'aborted') {
    return turnRecord('idle', tail.abortReason === 'interrupted' ? 'interrupted' : undefined, tail.turnId, updatedAt);
  }
  return turnRecord('failed', tail.error ?? 'provider_error', tail.turnId, updatedAt);
}

function turnRecord(state: CodexTurn['state'], reason: string | undefined, turnId: string | null, updatedAt: string): CodexTurn {
  const turn: CodexTurn = { state, updated_at: updatedAt };
  if (reason !== undefined) turn.reason = reason;
  if (turnId !== null) turn.turn_id = turnId;
  return turn;
}

export function writeProviderStateSync(path: string, record: ProviderStateRecord): void {
  atomicWriteJsonSync(path, record);
}

/**
 * Reconcile a record with one capture of its pane. The first matching rule wins.
 * `idle` means the screen shows the input prompt with no busy marker.
 */
export function reconcileWithPane(
  record: ProviderStateRecord | null,
  pane: { busy: boolean; idle: boolean; choiceOpen: boolean },
  nowMs: number,
): ProviderStateRecord | null {
  if (record === null) return null;
  // ACP reports through OMC's own channel, which the screen mirrors.
  if (record.source === 'acp') return record;
  // A choice dialog shows on screen even when the hook never reported it.
  if (record.state === 'working' && !pane.busy && pane.choiceOpen) {
    return { ...record, state: 'waiting', reason: 'choice_dialog' };
  }
  // The dialog is answered and the command runs again.
  if (record.state === 'waiting' && pane.busy && !pane.choiceOpen) {
    const { reason: _reason, ...working } = record;
    return { ...working, state: 'working' };
  }
  // A choice dialog the screen no longer shows, with no final entry from the provider: the screen decides again.
  // A screen that cannot be read shows no dialog either, so the record is not kept on it.
  if (record.state === 'waiting' && record.reason === 'choice_dialog' && !pane.choiceOpen) return null;
  // A working record the hook never closed: the idle screen decides.
  if (record.state === 'working' && pane.idle && nowMs - Date.parse(record.updated_at) > PROVIDER_STATE_STALE_MS) {
    return null;
  }
  return record;
}
