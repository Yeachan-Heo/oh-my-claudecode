import { lstat, open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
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
/** The newest part of a Codex rollout that is read; a longer rollout is read from its last bytes. */
const CODEX_TURN_WINDOW_BYTES = 1024 * 1024;
const ROLLOUT_FILE = /^rollout-.*\.jsonl$/;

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
  const turn = await readTurnWithinLimit(transcriptPath, Date.now());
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
async function readTurnWithinLimit(path: string, nowMs: number): Promise<CodexTurn | null> {
  const turn = await readCodexTurn(path);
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

/** The last turn event read from a rollout: how the turn stands, its id, and the time of the record that says so. */
interface CodexTurnEvent {
  state: CodexTurn['state'];
  reason?: string;
  turn_id?: string;
  at?: string;
}

/**
 * The turn a Codex rollout is in, from its last trusted turn event. Only the last 1 MiB is read. Never throws, never writes.
 * A working turn is dated by the newest record read; an ended turn by its own record. Without either, the file's mtime stands in.
 */
async function readCodexTurn(path: string): Promise<CodexTurn | null> {
  if (!isAbsolute(path) || !ROLLOUT_FILE.test(basename(path))) return null;
  try {
    if (!(await lstat(path)).isFile()) return null;
    const handle = await open(path, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile()) return null;
      const windowStart = Math.max(0, info.size - CODEX_TURN_WINDOW_BYTES);
      // The byte before the window tells whether the window's first line starts a line; that line is dropped unless it is whole.
      const from = windowStart > 0 ? windowStart - 1 : 0;
      const buffer = Buffer.alloc(info.size - from);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
      if (windowStart > 0) lines.shift();
      return turnOf(lines, windowStart > 0, info.mtime);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function turnOf(lines: string[], truncated: boolean, mtime: Date): CodexTurn | null {
  let newestAt: string | undefined;
  let started: { turnId?: string } | undefined;
  let event: CodexTurnEvent | undefined;
  for (const line of lines) {
    const record = parseLine(line);
    if (record === undefined) continue;
    const at = validTimestamp(record.timestamp);
    newestAt = at ?? newestAt;
    if (record.type !== 'event_msg' || !isRecord(record.payload)) continue;
    const payload = record.payload;
    const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : undefined;
    if (payload.type === 'task_started' || payload.type === 'turn_started') {
      started = { turnId };
      event = { state: 'working', turn_id: turnId };
      continue;
    }
    const end = endOf(payload);
    // The end of another turn than the one started last does not end this turn.
    const otherTurn = turnId !== undefined && started?.turnId !== undefined && started.turnId !== turnId;
    if (end === undefined || otherTurn) continue;
    event = { ...end, turn_id: turnId, at };
  }
  const fallback = mtime.toISOString();
  if (event === undefined) return truncated ? { state: 'working', updated_at: newestAt ?? fallback } : null;
  return turnRecord(event, event.state === 'working' ? (newestAt ?? fallback) : (event.at ?? fallback));
}

function turnRecord(event: CodexTurnEvent, updatedAt: string): CodexTurn {
  const turn: CodexTurn = { state: event.state, updated_at: updatedAt };
  if (event.reason !== undefined) turn.reason = event.reason;
  if (event.turn_id !== undefined) turn.turn_id = event.turn_id;
  return turn;
}

/** How a record ends a turn, or undefined when it does not end one. */
function endOf(payload: Record<string, unknown>): { state: CodexTurn['state']; reason?: string } | undefined {
  if (payload.type === 'turn_aborted') {
    return payload.reason === 'interrupted' ? { state: 'idle', reason: 'interrupted' } : { state: 'idle' };
  }
  if (payload.type !== 'task_complete' && payload.type !== 'turn_complete') return undefined;
  if (payload.error === undefined || payload.error === null) return { state: 'idle' };
  return { state: 'failed', reason: errorReason(payload.error) };
}

/** The named error of a failed turn when it is a reason, else a generic one. */
function errorReason(error: unknown): string {
  const info = isRecord(error) ? error.codex_error_info : undefined;
  const name = typeof info === 'string' ? info : isRecord(info) ? Object.keys(info)[0] : undefined;
  return name !== undefined && PROVIDER_STATE_REASON.test(name) ? name : 'provider_error';
}

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function validTimestamp(value: unknown): string | undefined {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  // A working record the hook never closed: the idle screen decides.
  if (record.state === 'working' && pane.idle && nowMs - Date.parse(record.updated_at) > PROVIDER_STATE_STALE_MS) {
    return null;
  }
  return record;
}
