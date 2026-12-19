/**
 * One turn of an ACP agent: a run (one prompt on a fresh agent session) or one turn of a persistent session.
 * A session turn resumes the agent session of its record, listens on the control socket for steer and cancel,
 * and sends the queued steer instructions as further prompts before it ends. Every turn is recorded in the registry
 * and streams its session/update events to .omc/state/acp/<id>.jsonl.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { getOmcRoot } from '../lib/worktree-paths.js';
import type { AcpAgentSpec } from './config.js';
import { AcpConnection } from './client.js';
import { listenControl, type ControlServer } from './control.js';
import { AcpError } from './jsonrpc.js';
import type { PermissionContext } from './permissions.js';
import { processStartedAt } from './process-identity.js';
import { readSession, saveSession, socketPathFor, touch, type SessionRecord } from './registry.js';

/** After a cancel the adapter gets this long to answer the prompt before the turn ends anyway. */
const CANCEL_GRACE_MS = 1000;
const HEARTBEAT_MS = 60_000;

export interface TurnOptions {
  alias: string;
  spec: AcpAgentSpec;
  cwd: string;
  task: string;
  model?: string;
  /** Cancels the prompt after this many milliseconds and fails the turn with ACP_TURN_TIMEOUT. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  permission: PermissionContext;
  mode: 'run' | 'session';
  label?: string;
  /** Session mode: the record of an earlier turn to continue. */
  resume?: SessionRecord;
}

export interface TurnResult {
  text: string;
  stopReason: string;
  record: SessionRecord;
  eventsPath: string;
}

export function newRunId(): string {
  return `acp-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

/** Path of the JSON-lines stream for one run or session: .omc/state/acp/<id>.jsonl. */
export function eventsPathFor(cwd: string, id: string): string {
  const dir = join(getOmcRoot(cwd), 'state', 'acp');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${id}.jsonl`);
}

/** Runs one turn and returns its reply. The adapter is stopped when the turn ends. */
export async function runAcpTurn(options: TurnOptions): Promise<TurnResult> {
  const cwd = resolve(options.cwd);
  const resume = options.resume;
  if (resume?.status === 'closed') throw new AcpError('ACP_SESSION_CLOSED', `ACP_SESSION_CLOSED: session ${resume.id} is closed`);
  if (resume?.status === 'running') throw new AcpError('ACP_SESSION_BUSY', `ACP_SESSION_BUSY: session ${resume.id} has a running turn`);
  if (resume && !resume.agentSessionId) {
    throw new AcpError('ACP_RESUME_UNSUPPORTED', `ACP_RESUME_UNSUPPORTED: session ${resume.id} has no agent session to continue`);
  }
  const now = new Date().toISOString();
  const base: SessionRecord = resume ?? {
    id: newRunId(),
    ...(options.label ? { label: options.label } : {}),
    alias: options.alias,
    cwd,
    mode: options.mode,
    status: 'idle',
    createdAt: now,
    updatedAt: now,
  };
  const eventsPath = eventsPathFor(cwd, base.id);
  const isSession = options.mode === 'session';

  let text = '';
  const queue: string[] = [];
  let accepting = true;
  let cancelRequested = false;
  let fireCancel: () => void = () => undefined;
  const cancelled = new Promise<void>((resolveCancel) => {
    fireCancel = resolveCancel;
  });
  let control: ControlServer | undefined;
  let connection: AcpConnection | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let stopReason: string | undefined;
  try {
    connection = await AcpConnection.open({
      spec: options.spec,
      cwd,
      ...(options.env ? { env: options.env } : {}),
      onUpdate: (params) => {
        appendFileSync(eventsPath, `${JSON.stringify({ method: 'session/update', params })}\n`);
        // params may be missing in a malformed update: the optional chain keeps that from throwing into the stream.
        const update = (params as { update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } } | undefined)
          ?.update;
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          text += update.content.text ?? '';
        }
      },
      permission: options.permission,
    });
    const sessionId = resume
      ? await connection.resumeSession(resume.agentSessionId!, cwd)
      : await connection.newSession(cwd);
    const adapterStartedAt = connection.pid !== undefined ? processStartedAt(connection.pid) : undefined;
    const running: SessionRecord = {
      ...base,
      agentSessionId: sessionId,
      protocolVersion: connection.protocolVersion,
      loadSession: connection.loadSession,
      status: 'running',
      ownerPid: process.pid,
      ...(connection.pid !== undefined ? { adapterPid: connection.pid } : {}),
      ...(adapterStartedAt !== undefined ? { adapterStartedAt } : {}),
    };
    saveSession(touch(running));
    heartbeat = setInterval(() => beatSession(cwd, running.id), HEARTBEAT_MS);
    heartbeat.unref();

    if (isSession) {
      control = await listenControl(socketPathFor(cwd, running.id), {
        steer: (instruction) => {
          if (!accepting) return { ok: false, error: 'the turn has ended; start a new turn with spawn --resume' };
          queue.push(instruction);
          return { ok: true };
        },
        cancel: () => {
          if (!accepting) return { ok: false, error: 'the turn has ended' };
          cancelRequested = true;
          queue.length = 0;
          fireCancel();
          return { ok: true };
        },
      });
    }
    if (options.model) await connection.setModel(sessionId, options.model);

    stopReason = await promptWithLimits(connection, sessionId, options.task, cancelled, options.timeoutMs);
    while (queue.length > 0 && !cancelRequested) {
      const instruction = queue.shift() as string;
      stopReason = await promptWithLimits(connection, sessionId, instruction, cancelled, options.timeoutMs);
    }
    // Set in the same synchronous step as the queue check: a steer after this point is refused.
    accepting = false;
    return { text, stopReason, record: running, eventsPath };
  } finally {
    accepting = false;
    if (heartbeat) clearInterval(heartbeat);
    await control?.close();
    await connection?.close();
    if (connection) recordTurnEnd(cwd, base, isSession, stopReason);
  }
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
 * The owner and adapter pids are cleared, so the record no longer names a running adapter.
 */
function recordTurnEnd(cwd: string, base: SessionRecord, isSession: boolean, stopReason: string | undefined): void {
  const latest = readSession(cwd, base.id) ?? base;
  const closed = !isSession || latest.status === 'closed';
  const next: SessionRecord = { ...latest, status: closed ? 'closed' : 'idle' };
  delete next.ownerPid;
  delete next.adapterPid;
  delete next.adapterStartedAt;
  if (stopReason !== undefined) next.lastStopReason = stopReason;
  saveSession(touch(next));
}

/**
 * One prompt. A cancel asks the adapter to stop and the prompt then ends as cancelled, once the adapter answers or
 * after CANCEL_GRACE_MS. A timeout cancels the prompt and rejects with ACP_TURN_TIMEOUT.
 */
async function promptWithLimits(
  connection: AcpConnection,
  sessionId: string,
  text: string,
  cancelled: Promise<void>,
  timeoutMs: number | undefined,
): Promise<string> {
  const turn = connection.prompt(sessionId, text);
  const stopped = cancelled.then(async () => {
    connection.cancel(sessionId);
    await Promise.race([turn, delay(CANCEL_GRACE_MS)]);
    return 'cancelled';
  });
  if (!timeoutMs) return Promise.race([turn, stopped]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      connection.cancel(sessionId);
      reject(new AcpError('ACP_TURN_TIMEOUT', `ACP turn exceeded ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([turn, stopped, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
