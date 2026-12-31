/**
 * An ACP agent in a team worker's pane: one adapter for the worker's whole life, one prompt per line typed into the pane, and the
 * worker's state in its provider-state.json. The agent's text is written behind "| " at the start of every row, so a reply that
 * looks like a prompt or a busy marker does not change what the pane reads.
 */
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface, emitKeypressEvents } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { AcpConnection, withDeadline } from '../acp/client.js';
import type { AcpAgentSpec, PermissionPolicyName } from '../acp/config.js';
import { AcpError } from '../acp/jsonrpc.js';
import type { PermissionAnswer, PermissionContext, PermissionParams } from '../acp/permissions.js';
import { processStartedAt } from '../acp/process-identity.js';
import type { SessionRecord } from '../acp/registry.js';
import { beatSession, recordTurnEnd, recordTurnStart } from '../acp/session-record.js';
import { eventsPathFor, newRunId } from '../acp/turn.js';
import { writeProviderStateSync, type ProviderStateKind, type ProviderStateRecord } from './provider-state.js';
import { absPath, TeamPaths } from './state-paths.js';

export const ACP_WORKER_PROVIDERS = ['gemini', 'codex', 'opencode'] as const;
export type AcpWorkerProvider = (typeof ACP_WORKER_PROVIDERS)[number];

/** Gemini and Codex start with every question answered; OpenCode keeps its own rules, so each question is asked in the pane. */
const PERMISSION_POLICY: Record<AcpWorkerProvider, PermissionPolicyName> = {
  gemini: 'approve-all',
  codex: 'approve-all',
  opencode: 'ask',
};

export const ACP_WORKER_CANCEL_GRACE_MS = 10_000;
/** The limit on each step of the start (spawn, initialize, session, model). An npx adapter may download its package first. */
const ACP_WORKER_START_TIMEOUT_MS = 120_000;
const HEARTBEAT_MS = 60_000;
const WORKING_WRITE_MS = 5_000;
const QUEUE_LIMIT = 50;
const STATUS_LINE = 'Working (esc to interrupt)';
const PROMPT_LINE = '› ';
const STOP_SIGNALS = ['SIGTERM', 'SIGHUP'] as const;
const ESCAPE_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// Control characters other than the line feed and the tab, and the C1 controls, which some terminals read as escape sequences.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export interface AcpWorkerOptions {
  provider: AcpWorkerProvider;
  spec: AcpAgentSpec;
  model?: string;
  /** The directory the agent works in: the session starts there whatever the adapter's own start directory. */
  cwd: string;
  /** The team leader's directory: the record is kept there, and so is the worker's provider-state.json. */
  recordCwd: string;
  env: NodeJS.ProcessEnv;
  input: Readable;
  output: Writable;
  cancelGraceMs?: number;
  startTimeoutMs?: number;
}

interface SessionUpdate {
  sessionUpdate?: string;
  toolCallId?: string;
  title?: string;
  status?: string;
  content?: { type?: string; text?: string };
}

/** A permission request waiting for the answer typed into the pane. */
interface Question {
  title: string;
  answer: (verdict: PermissionAnswer) => void;
}

type TurnEnd = { ok: true; stopReason: string } | { ok: false; error: unknown };
type Tail = 'none' | 'status' | 'prompt';

/**
 * What the pane shows: whole rows, and below them the status or the prompt, redrawn after each row. A row that is written is never
 * moved back to, so the rows keep their text whatever the width of the pane.
 */
class Screen {
  private tail: Tail = 'none';
  private wanted: Tail = 'none';

  constructor(private readonly output: Writable) {}

  /** Writes one whole row above the tail. */
  line(text: string): void {
    this.leaveTail();
    this.output.write(`${text}\n`);
    this.drawTail();
  }

  setTail(wanted: Tail): void {
    this.wanted = wanted;
    this.leaveTail();
    this.drawTail();
  }

  private leaveTail(): void {
    if (this.tail === 'none') return;
    this.output.write('\r\x1b[2K');
    this.tail = 'none';
  }

  private drawTail(): void {
    if (this.wanted === 'none' || this.tail !== 'none') return;
    this.output.write(this.wanted === 'status' ? STATUS_LINE : PROMPT_LINE);
    this.tail = this.wanted;
  }
}

function clean(text: string): string {
  return text.replace(ESCAPE_SEQUENCE, '').replace(CONTROL_CHARACTER, '');
}

function singleLine(text: string): string {
  return clean(text).replace(/\r?\n/g, ' ').trim();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTerminal(stream: object): boolean {
  return (stream as { isTTY?: boolean }).isTTY === true;
}

/** The team and worker names and the launch attempt, from the environment the team launch sets. */
function workerIdentity(env: NodeJS.ProcessEnv): { team: string; worker: string; launchAttemptId: string } {
  const parts = (env.OMC_TEAM_WORKER ?? '').split('/');
  const launchAttemptId = env.OMC_WORKER_LAUNCH_ATTEMPT_ID;
  if (parts.length !== 2 || !parts[0] || !parts[1] || !launchAttemptId) {
    throw new Error('acp_worker_identity_missing: OMC_TEAM_WORKER and OMC_WORKER_LAUNCH_ATTEMPT_ID are required');
  }
  return { team: parts[0], worker: parts[1], launchAttemptId };
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(undefined), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs the worker until its input ends, a stop signal arrives or Ctrl+C is pressed at rest. Returns the process exit code: 0 for a
 * stop, 1 when the agent could not start, stopped, or exited.
 */
export async function runAcpWorker(options: AcpWorkerOptions): Promise<number> {
  const { provider, spec, model, env, input, output } = options;
  const cwd = resolve(options.cwd);
  const recordCwd = resolve(options.recordCwd);
  const cancelGraceMs = options.cancelGraceMs ?? ACP_WORKER_CANCEL_GRACE_MS;
  const startTimeoutMs = options.startTimeoutMs ?? ACP_WORKER_START_TIMEOUT_MS;
  const identity = workerIdentity(env);
  const statePath = absPath(recordCwd, TeamPaths.providerState(identity.team, identity.worker));
  const screen = new Screen(output);

  const started = new Date().toISOString();
  const base: SessionRecord = {
    id: newRunId(),
    alias: provider,
    cwd: recordCwd,
    mode: 'run',
    status: 'idle',
    team_worker: `${identity.team}/${identity.worker}`,
    createdAt: started,
    updatedAt: started,
  };
  const eventsPath = eventsPathFor(recordCwd, base.id);
  let record: SessionRecord = base;
  let lastStop: string | undefined;
  const live: {
    connection?: AcpConnection;
    opening?: Promise<AcpConnection>;
    heartbeat?: ReturnType<typeof setInterval>;
  } = {};
  const startAbort = new AbortController();

  let sessionId: string | undefined;
  let turnNumber = 0;
  let turnId: string | undefined;
  let turnActive = false;
  let cancelling = false;
  let fireCancel: (() => void) | undefined;
  let lastWorkingAt = 0;
  let wake: (() => void) | undefined;
  /** Agent text of the row being written; it is written when the row ends, so no row is ever redrawn. */
  let row: string[] = [];
  const queue: string[] = [];
  const questions: Question[] = [];
  const seenTools = new Set<string>();

  let finished = false;
  let stopRun: (code: number) => void = () => undefined;
  const stopped = new Promise<number>((resolveStop) => {
    stopRun = resolveStop;
  });
  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    stopRun(code);
  };

  const writeState = (state: ProviderStateKind, reason?: string): void => {
    if (finished) return;
    const next: ProviderStateRecord = {
      schema_version: 1,
      provider,
      source: 'acp',
      launch_attempt_id: identity.launchAttemptId,
      state,
      updated_at: new Date().toISOString(),
      ...(reason !== undefined ? { reason } : {}),
      ...(turnId !== undefined ? { turn_id: turnId } : {}),
      ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    };
    // A state that cannot be written does not end the turn: the next write replaces it.
    try {
      writeProviderStateSync(statePath, next);
    } catch {
      // Ignored on purpose.
    }
  };

  const markWorking = (force: boolean): void => {
    const now = Date.now();
    if (!force && now - lastWorkingAt < WORKING_WRITE_MS) return;
    lastWorkingAt = now;
    writeState('working');
  };

  /** Writes the agent row being written, if it has text. */
  const writeRow = (): void => {
    screen.line(`| ${row.join('')}`);
    row = [];
  };

  /** Writes the agent row being written, if it has text: before any other line, so the text stays in order. */
  const endRow = (): void => {
    if (row.length > 0) writeRow();
  };

  /** Writes a line that is not agent text, after the agent row being written. */
  const say = (text: string): void => {
    endRow();
    screen.line(text);
  };

  /** Characters of agent text per row: the pane width less the "| " in front. No limit when the output has no width. */
  const textColumns = (): number => {
    const columns = (output as { columns?: number }).columns;
    return typeof columns === 'number' && columns > 2 ? columns - 2 : Number.POSITIVE_INFINITY;
  };

  const agentText = (raw: string): void => {
    const columns = textColumns();
    for (const character of clean(raw)) {
      if (character === '\n') {
        writeRow();
        continue;
      }
      row.push(character);
      if (row.length >= columns) writeRow();
    }
  };

  const onUpdate = (params: unknown): void => {
    appendFileSync(eventsPath, `${JSON.stringify({ method: 'session/update', params })}\n`);
    const update = (params as { update?: SessionUpdate } | undefined)?.update;
    if (!update) return;
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      agentText(update.content.text ?? '');
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const key = update.toolCallId;
      if (key === undefined || !seenTools.has(key)) {
        if (key !== undefined) seenTools.add(key);
        say(`[tool] ${singleLine(update.title ?? 'tool')} (${singleLine(update.status ?? 'pending')})`);
      }
    }
    if (turnActive && questions.length === 0) markWorking(false);
  };

  /** Shows the question at the head of the queue: one question is on the pane at a time. */
  const showQuestion = (question: Question): void => {
    screen.setTail('none');
    say(`Permission needed: ${question.title}. Type y or n and press Enter.`);
    writeState('waiting', 'permission');
  };

  /** Answers every question still open: the turn that asked them has ended or is being cancelled. */
  const settleQuestions = (answer: PermissionAnswer): void => {
    for (const question of questions.splice(0)) question.answer(answer);
  };

  // The question of a permission request: the answer comes from the next line typed into the pane. A request that arrives when no
  // turn is running, or while the turn is being cancelled, is answered as cancelled without a question.
  const ask = (params: PermissionParams): Promise<PermissionAnswer> =>
    new Promise((resolveAnswer) => {
      if (!turnActive || cancelling) {
        resolveAnswer('cancel');
        return;
      }
      const question: Question = {
        title: singleLine(params.toolCall?.title ?? params.toolCall?.kind ?? 'tool call'),
        answer: resolveAnswer,
      };
      questions.push(question);
      if (questions.length === 1) showQuestion(question);
    });

  const permission: PermissionContext = {
    policy: PERMISSION_POLICY[provider],
    nonInteractiveDeny: false,
    interactive: true,
    ask,
  };

  const cancelTurn = (): void => {
    if (!turnActive || cancelling) return;
    cancelling = true;
    settleQuestions('cancel');
    fireCancel?.();
  };

  const onLine = (raw: string): void => {
    if (finished) return;
    const text = clean(raw);
    if (text.trim() === '') return;
    const question = questions[0];
    if (question !== undefined) {
      const answer = text.trim().toLowerCase();
      if (answer === 'y' || answer === 'yes' || answer === 'n' || answer === 'no') {
        questions.shift();
        question.answer(answer.startsWith('y') ? 'allow' : 'refuse');
        const next = questions[0];
        if (next !== undefined) {
          showQuestion(next);
        } else {
          markWorking(true);
          screen.setTail('status');
        }
        return;
      }
    }
    if (queue.length >= QUEUE_LIMIT) {
      say('Queue full; instruction not accepted.');
      return;
    }
    queue.push(text);
    say(`Instruction received (${[...text].length} characters).`);
    wake?.();
    wake = undefined;
  };

  const onKeypress = (_text: string | undefined, key: { name?: string; ctrl?: boolean } | undefined): void => {
    if (key?.name === 'escape') {
      cancelTurn();
    } else if (key?.ctrl && key.name === 'c') {
      if (turnActive) cancelTurn();
      else finish(0);
    }
  };
  const onSignal = (): void => finish(0);

  emitKeypressEvents(input);
  input.on('keypress', onKeypress);
  const rl = createInterface({ input, terminal: isTerminal(input) });
  rl.on('line', onLine);
  rl.on('close', () => finish(0));
  // Ctrl+C reaches the keypress listener; without a listener here readline would pause the input on it.
  rl.on('SIGINT', () => undefined);
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);

  const failStart = (error: unknown): number => {
    writeState('failed', 'acp_start_failed');
    say(`The agent did not start: ${singleLine(messageOf(error))}`);
    return 1;
  };

  const runPrompt = async (connection: AcpConnection, session: string, text: string): Promise<number | undefined> => {
    turnNumber += 1;
    turnId = `${session}:${turnNumber}`;
    turnActive = true;
    cancelling = false;
    const cancelled = new Promise<void>((resolveCancel) => {
      fireCancel = resolveCancel;
    });
    markWorking(true);
    screen.setTail('status');
    const turn = connection.prompt(session, text).then(
      (stopReason): TurnEnd => ({ ok: true, stopReason }),
      (error: unknown): TurnEnd => ({ ok: false, error }),
    );
    let end: TurnEnd | undefined = await Promise.race([turn, cancelled.then(() => undefined)]);
    if (end === undefined) {
      say('Stopping...');
      connection.cancel(session);
      end = await within(turn, cancelGraceMs);
      if (end === undefined) {
        turnActive = false;
        fireCancel = undefined;
        screen.setTail('none');
        writeState('failed', 'cancel_timeout');
        say('The agent did not stop; closing it.');
        return 1;
      }
    }
    turnActive = false;
    fireCancel = undefined;
    settleQuestions('cancel');
    if (finished) return 0;
    screen.setTail('none');
    endRow();
    if (!end.ok) {
      if (end.error instanceof AcpError && end.error.code === 'ACP_RPC_ERROR') {
        writeState('failed', 'provider_error');
        say(`Agent error: ${singleLine(messageOf(end.error))}`);
        return undefined;
      }
      writeState('failed', 'acp_adapter_exited');
      say('The agent exited.');
      return 1;
    }
    lastStop = end.stopReason;
    if (end.stopReason === 'refusal' || end.stopReason === 'max_tokens' || end.stopReason === 'max_turn_requests') {
      writeState('failed', end.stopReason);
    } else if (end.stopReason === 'cancelled') {
      writeState('idle', 'interrupted');
    } else {
      writeState('idle');
    }
    return undefined;
  };

  const serve = async (): Promise<number> => {
    const opening = AcpConnection.open({
      spec,
      cwd,
      env,
      inheritEnv: true,
      onUpdate,
      permission,
      timeoutMs: startTimeoutMs,
      signal: startAbort.signal,
    });
    live.opening = opening;
    let connection: AcpConnection;
    try {
      connection = await opening;
    } catch (error) {
      return finished ? 0 : failStart(error);
    }
    live.connection = connection;
    if (finished) return 0;
    let session: string;
    try {
      session = await withDeadline(connection.newSession(cwd), startTimeoutMs, 'session/new');
      if (model !== undefined) await withDeadline(connection.setModel(session, model), startTimeoutMs, 'the model selection');
    } catch (error) {
      return finished ? 0 : failStart(error);
    }
    if (finished) return 0;
    sessionId = session;
    const startedAt = connection.pid !== undefined ? processStartedAt(connection.pid) : undefined;
    // A worker listens on no control socket: its turns are not steered, so there is no control endpoint.
    record = recordTurnStart(
      base,
      session,
      { protocolVersion: connection.protocolVersion, loadSession: connection.loadSession, pid: connection.pid, startedAt },
      undefined,
    );
    const heartbeat = setInterval(() => beatSession(recordCwd, base.id), HEARTBEAT_MS);
    heartbeat.unref();
    live.heartbeat = heartbeat;
    writeState('idle');
    // An adapter that exits while no turn runs ends the worker here; during a turn the turn's request fails instead.
    void connection.exited.then(() => {
      if (turnActive || finished) return;
      writeState('failed', 'acp_adapter_exited');
      say('The agent exited.');
      finish(1);
    });

    for (;;) {
      if (queue.length === 0) {
        screen.setTail('prompt');
        await new Promise<void>((resolveWake) => {
          wake = resolveWake;
        });
        if (finished) return 0;
        continue;
      }
      const text = queue.shift() as string;
      const exit = await runPrompt(connection, session, text);
      if (exit !== undefined) return exit;
    }
  };

  try {
    say(`omc acp worker: ${provider}`);
    return await Promise.race([serve(), stopped]);
  } finally {
    if (live.heartbeat) clearInterval(live.heartbeat);
    input.off('keypress', onKeypress);
    rl.close();
    // A start still in progress is cancelled; the adapter is closed once it is up or stopped, so none is left running.
    if (live.connection) {
      await live.connection.close();
    } else if (live.opening) {
      startAbort.abort();
      await live.opening.then((connection) => connection.close(), () => undefined);
    }
    recordTurnEnd(recordCwd, record, false, lastStop);
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
  }
}
