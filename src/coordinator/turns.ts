import { maskSecrets } from '../../scripts/lib/jev-mask.mjs';
import { coordinatorEnabled, isCoordinatorKey } from '../../scripts/lib/coordinator-events.mjs';
import { resumeBackgroundSession, runBackgroundCommand } from '../../scripts/lib/bg-session.mjs';
import { assertUnderRoots } from './start.js';
import { readHostAgents, type HostAgent } from './agents.js';
import { CoordinatorError, refuseOptionLike } from './envelope.js';
import { lastSeq, readAllEvents, readEvents, type CoordinatorEvent } from './events.js';
import { findEntry, readRegistry, updateRegistry, type RegistryEntry } from './registry.js';

/**
 * Turns of a session: send a prompt, wait for the end of a turn, read a turn's text and the tail of the log.
 * The host state (claude agents --json) and the event log decide together; neither alone ends a turn.
 */

const POLL_MS = 250;
const TAIL_BYTES = 64 * 1024;
/** Stop-hook reads with the host in `done` and no turn_completed row before the wait gives up. */
const DONE_WITHOUT_EVENT_READS = 3;
/**
 * After a wait starts, `done` reads count toward the Stop-hook failure only once the host has shown `working` or this time
 * has passed: the host may still show the previous turn's `done` for a moment after a send.
 */
const SEND_GRACE_MS = 1_500;

const starterOf = (env: NodeJS.ProcessEnv): string => env.OMC_JEV_SESSION_STARTER?.trim() || 'claude';

function requireText(value: unknown, code: string, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new CoordinatorError(code, message);
  return value;
}

export function entryOf(session: string): RegistryEntry {
  const entry = findEntry(readRegistry(), session);
  if (!entry) throw new CoordinatorError('session_not_found', `no registered session ${session}`);
  return entry;
}

function hostRowOf(entry: RegistryEntry, rows: HostAgent[]): HostAgent | undefined {
  return rows.find((row) => (entry.id !== null && row.id === entry.id) || (entry.sessionId !== null && row.sessionId === entry.sessionId));
}

/** Writes a full session id into the registry once the host or the log shows it. */
function withSessionId(entry: RegistryEntry, row: HostAgent | undefined, events: CoordinatorEvent[]): RegistryEntry {
  if (entry.sessionId) return entry;
  const fromLog = events.find((event) => typeof event.session_id === 'string' && event.session_id.length > 0)?.session_id;
  const sessionId = typeof row?.sessionId === 'string' && row.sessionId ? row.sessionId : fromLog ?? null;
  if (!sessionId) return entry;
  return updateRegistry((entries) => {
    const next = entries.map((item) => (item.key === entry.key ? { ...item, sessionId, updatedAt: new Date().toISOString() } : item));
    return { entries: next, value: next.find((item) => item.key === entry.key) as RegistryEntry };
  });
}

export function sendPrompt(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const session = requireText(args.session, 'session_required', 'session is required');
  const prompt = requireText(args.prompt, 'prompt_required', 'prompt is required');
  if (/^[/!]/.test(prompt.trimStart())) {
    throw new CoordinatorError('prompt_not_allowed', 'a prompt that starts with / or ! is a command of the host, not a message: it is not sent');
  }
  refuseOptionLike(prompt, 'prompt');
  const onFork = args.on_fork === undefined ? 'adopt' : args.on_fork;
  if (onFork !== 'adopt' && onFork !== 'stop') throw new CoordinatorError('on_fork_invalid', 'on_fork is adopt or stop');
  const entry = entryOf(session);
  assertUnderRoots(entry.cwd, env);
  const row = hostRowOf(entry, readHostAgents(starterOf(env), env));
  if (!row) throw new CoordinatorError('session_not_found', `session ${session} is not on the host`);
  if (row.state === 'working') throw new CoordinatorError('session_busy', 'the session is working; wait for its turn to end');
  if (row.state === 'blocked') {
    throw new CoordinatorError('waiting_for_input', `the session waits for an answer: ${String(row.waitingFor ?? 'input')}`);
  }
  if (row.state !== 'done') throw new CoordinatorError('session_not_running', `the session is ${String(row.state ?? 'unknown')}`);
  const current = withSessionId(entry, row, readEvents(entry.key, 0, 500));
  if (!current.sessionId) throw new CoordinatorError('session_id_pending', 'the full session id is not known yet');
  const turnId = lastSeq(entry.key);
  const sent = resumeBackgroundSession({
    starter: starterOf(env),
    cwd: entry.cwd,
    env,
    sessionId: current.sessionId,
    prompt,
    settingsFile: entry.settingsPath ?? undefined,
  });
  if (sent.error || sent.status !== 0) {
    throw new CoordinatorError('send_failed', `claude --resume failed (${sent.error ? sent.error.message : `exit ${sent.status}`}): ${sent.output.trim().slice(0, 300)}`);
  }
  const newId = sent.id ?? entry.id;
  const forked = newId !== null && newId !== entry.id;
  if (forked && onFork === 'stop') {
    runBackgroundCommand({ starter: starterOf(env), argv: ['stop', String(newId)], cwd: entry.cwd, env });
    throw new CoordinatorError('session_forked', `the host continued the session as a copy ${String(newId)}; the copy was stopped`);
  }
  if (forked) {
    // The copy has its own full session id; the hooks of the copy find the session by it. The prompt is sent already, so a host
    // read that fails here leaves the copy without a full id (the next host read of the session fills it in) and fails nothing.
    let copySessionId: string | null = null;
    try {
      const copy = readHostAgents(starterOf(env), env).find((item) => item.id === newId);
      copySessionId = typeof copy?.sessionId === 'string' && copy.sessionId !== '' ? copy.sessionId : null;
    } catch {
      // copySessionId stays null: see above.
    }
    updateRegistry((entries) => ({
      entries: entries.map((item) => (item.key === entry.key ? { ...item, id: newId, sessionId: copySessionId, forked: true, updatedAt: new Date().toISOString() } : item)),
      value: undefined,
    }));
  }
  // The log end before the send: wait_turn with this after_seq returns the first turn completed after the send.
  return { key: entry.key, after_seq: turnId, id: newId, forked };
}

export async function waitTurn(args: Record<string, unknown>, env: NodeJS.ProcessEnv, afterSeq: number, timeoutMs: number): Promise<Record<string, unknown>> {
  const entry = entryOf(requireText(args.session, 'session_required', 'session is required'));
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let doneReads = 0;
  let sawWorking = false;
  for (;;) {
    const events = readAllEvents(entry.key).filter((event) => event.seq > afterSeq);
    const failed = events.find((event) => event.type === 'turn_failed');
    if (failed) throw new CoordinatorError('turn_failed', `the turn failed: ${String(failed.error ?? 'unknown error')}`);
    const completed = [...events].reverse().find((event) => event.type === 'turn_completed');
    const row = hostRowOf(entry, readHostAgents(starterOf(env), env));
    if (row?.state === 'working') sawWorking = true;
    // A session that left the host list can still have a finished turn in the log: that turn is the answer.
    if (completed && (row === undefined || row.state === 'done')) {
      return { completed: true, turn_id: completed.seq, last_assistant_message: completed.last_assistant_message ?? '' };
    }
    if (row === undefined && events.some((event) => event.type === 'session_ended')) {
      throw new CoordinatorError('session_ended', 'the session ended before its turn completed');
    }
    if (row?.state === 'blocked') return { blocked: true, waiting_for: row.waitingFor ?? null };
    if (row?.state === 'done' && !completed) {
      if (sawWorking || Date.now() - startedAt >= SEND_GRACE_MS) doneReads += 1;
      if (doneReads >= DONE_WITHOUT_EVENT_READS) {
        throw new CoordinatorError('turn_ended_without_event', 'the host reports the session done but no turn_completed row came; the Stop hook may be off (OMC_SKIP_HOOKS) or the coordinator is not enabled');
      }
    } else {
      doneReads = 0;
    }
    if (Date.now() >= deadline) return { timed_out: true };
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export function readTurn(args: Record<string, unknown>): Record<string, unknown> {
  const entry = entryOf(requireText(args.session, 'session_required', 'session is required'));
  const turnId = args.turn_id;
  if (typeof turnId !== 'number' || !Number.isInteger(turnId) || turnId < 1) throw new CoordinatorError('turn_id_invalid', 'turn_id is a sequence number of 1 or more');
  const [row] = readEvents(entry.key, turnId - 1, 1);
  if (!row || row.seq !== turnId || row.type !== 'turn_completed') throw new CoordinatorError('turn_not_found', `no completed turn ${turnId}`);
  return { turn_id: turnId, last_assistant_message: row.last_assistant_message ?? '' };
}

export function readTail(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const entry = entryOf(requireText(args.session, 'session_required', 'session is required'));
  if (!entry.id) throw new CoordinatorError('session_id_pending', 'the session has no short id yet');
  const lines = typeof args.lines === 'number' && Number.isInteger(args.lines) && args.lines > 0 ? Math.min(args.lines, 2000) : 50;
  // A long log is read whole, so the tail is cut from the full text; the default 1 MiB buffer would fail such a read.
  const result = runBackgroundCommand({ starter: starterOf(env), argv: ['logs', entry.id], cwd: entry.cwd, env, maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new CoordinatorError('logs_failed', `claude logs failed (${result.error ? result.error.message : `exit ${result.status}`})`);
  const masked = maskSecrets(result.output);
  const bounded = masked.length > TAIL_BYTES ? masked.slice(masked.length - TAIL_BYTES) : masked;
  return { text: bounded.split('\n').slice(-lines).join('\n') };
}

export function registerSession(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown> {
  if (!coordinatorEnabled()) {
    throw new CoordinatorError('hooks_not_enabled', 'register_session needs coordinator.enabled in .omc-config.json (the Stop hook records turns only then)');
  }
  const sessionId = requireText(args.session_id, 'session_id_required', 'session_id is required');
  if (!isCoordinatorKey(sessionId)) throw new CoordinatorError('session_id_invalid', 'session_id must be 1 to 128 letters, digits, "-" or "_"');
  const known = findEntry(readRegistry(), sessionId);
  if (known) return { key: known.key, id: known.id, sessionId: known.sessionId, registered: true };
  const row = readHostAgents(starterOf(env), env).find((item) => item.sessionId === sessionId);
  if (!row) throw new CoordinatorError('session_not_found', `session ${sessionId} is not on the host`);
  assertUnderRoots(typeof row.cwd === 'string' ? row.cwd : '', env);
  const now = new Date().toISOString();
  updateRegistry((entries) => ({
    entries: [...entries, {
      key: sessionId, id: typeof row.id === 'string' ? row.id : null, sessionId, settingsPath: null, cwd: typeof row.cwd === 'string' ? row.cwd : '',
      idempotencyKey: null, name: typeof row.name === 'string' ? row.name : sessionId, profile: null, registered: true, forked: false, createdAt: now, updatedAt: now,
    }],
    value: undefined,
  }));
  return { key: sessionId, id: typeof row.id === 'string' ? row.id : null, sessionId, registered: true };
}
