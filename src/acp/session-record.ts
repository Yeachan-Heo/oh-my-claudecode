/**
 * The registry record of one ACP turn: written when the turn starts, beaten while it runs, and written again when it ends.
 * A run and a session share these; the turn itself (turn.ts) and the team worker (src/team/acp-worker.ts) both use them.
 */
import { readSession, saveSession, touch, type SessionRecord } from './registry.js';

/** What the started adapter reports and the record keeps. */
export interface AdapterFacts {
  protocolVersion: number;
  loadSession: boolean;
  pid: number | undefined;
  startedAt: string | undefined;
}

/**
 * Writes the record of a turn that is running: the agent session, the adapter it started, and this process as its owner.
 * Returns the record that was written.
 */
export function recordTurnStart(
  base: SessionRecord,
  agentSessionId: string,
  adapter: AdapterFacts,
  controlEndpoint: string | undefined,
): SessionRecord {
  const running: SessionRecord = {
    ...base,
    agentSessionId,
    protocolVersion: adapter.protocolVersion,
    loadSession: adapter.loadSession,
    status: 'running',
    ownerPid: process.pid,
    ...(adapter.pid !== undefined ? { adapterPid: adapter.pid } : {}),
    ...(adapter.startedAt !== undefined ? { adapterStartedAt: adapter.startedAt } : {}),
    ...(controlEndpoint !== undefined ? { controlEndpoint } : {}),
  };
  saveSession(touch(running));
  return running;
}

/**
 * One liveness beat: rewrites the record's updatedAt. It runs from a timer, where a throw would end the MCP server process, so a failed
 * beat (a disk error, a record cut short by a concurrent write) is ignored; the turn's end writes the record again.
 */
export function beatSession(cwd: string, id: string): void {
  try {
    const latest = readSession(cwd, id);
    if (latest) saveSession(touch(latest));
  } catch {
    // Ignored: the beat is only a liveness signal.
  }
}

/**
 * Writes the record after a turn: a run is closed; a session is idle again unless it was closed while the turn ran.
 * The owner and adapter pids and the control endpoint are cleared, so the record no longer names a running adapter or a listening turn.
 */
export function recordTurnEnd(cwd: string, base: SessionRecord, isSession: boolean, stopReason: string | undefined): void {
  const latest = readSession(cwd, base.id) ?? base;
  const closed = !isSession || latest.status === 'closed';
  const next: SessionRecord = { ...latest, status: closed ? 'closed' : 'idle' };
  delete next.ownerPid;
  delete next.adapterPid;
  delete next.adapterStartedAt;
  delete next.controlEndpoint;
  if (stopReason !== undefined) next.lastStopReason = stopReason;
  saveSession(touch(next));
}
