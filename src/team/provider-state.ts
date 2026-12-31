import { open } from 'node:fs/promises';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { absPath, assertTeamStatePathSafe, TeamPaths } from './state-paths.js';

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
 */
export async function readProviderState(
  teamName: string,
  workerName: string,
  cwd: string,
  launchAttemptId: string | undefined,
): Promise<ProviderStateRecord | null> {
  if (!launchAttemptId) return null;
  const relativePath = TeamPaths.providerState(teamName, workerName);
  try {
    await assertTeamStatePathSafe(cwd, relativePath);
    const text = await readBoundedText(absPath(cwd, relativePath));
    if (text === null) return null;
    return parseRecord(JSON.parse(text), launchAttemptId, Date.now());
  } catch {
    return null;
  }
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
