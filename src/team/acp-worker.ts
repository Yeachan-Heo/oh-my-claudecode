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
import { characterAt, getCharWidth, sliceByWidth, stringWidth, truncateToWidth } from '../utils/string-width.js';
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
export const ACP_WORKER_START_TIMEOUT_MS = 120_000;
const HEARTBEAT_MS = 60_000;
const WORKING_WRITE_MS = 5_000;
const QUEUE_LIMIT = 50;
const STATUS_LINE = 'Working (esc to interrupt)';
const PROMPT_LINE = '› ';
const ANSWER_LINE = 'answer: ';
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
type Tail = 'none' | 'start' | 'status' | 'prompt' | 'answer';
type DrawnTail = Exclude<Tail, 'none'>;
const TAIL_LABEL: Record<DrawnTail, string> = {
  start: 'Starting... ',
  status: `${STATUS_LINE} `,
  prompt: PROMPT_LINE,
  answer: ANSWER_LINE,
};

/**
 * What the pane shows: whole rows, and below them the tail: the start, the status, the prompt or the answer prompt, with the text typed
 * into the input line, redrawn after each change. A row that is written is never moved back to, so the rows keep their text whatever the width
 * of the pane.
 */
class Screen {
  private tail: Tail = 'none';
  private wanted: Tail = 'none';
  private typed = '';
  private cursor = 0;

  constructor(private readonly output: Writable) {}

  /** Writes one whole row above the tail. */
  line(text: string): void {
    this.leaveTail();
    this.output.write(`${text}\n`);
    this.drawTail();
  }

  setTail(wanted: Tail): void {
    this.wanted = wanted;
    this.redraw();
  }

  /** Shows the input line in the tail: its text, and the cursor, which the tail keeps in view. */
  setInput(typed: string, cursor: number): void {
    this.typed = typed;
    this.cursor = cursor;
    this.redraw();
  }

  private redraw(): void {
    this.leaveTail();
    this.drawTail();
  }

  private leaveTail(): void {
    if (this.tail === 'none') return;
    this.output.write('\r\x1b[2K');
    this.tail = 'none';
  }

  private drawTail(): void {
    if (this.wanted === 'none') return;
    this.output.write(tailText(this.wanted, this.typed, this.cursor, columnsOf(this.output)));
    this.tail = this.wanted;
  }
}

/**
 * The tail row: its label, then the typed text as it ends at the cursor. The part that does not fit is cut at its start, so the newest
 * text stays visible and the row stays one row. Tabs are drawn as spaces.
 */
function tailText(tail: DrawnTail, typed: string, cursor: number, columns: number | undefined): string {
  const label = TAIL_LABEL[tail];
  const shown = clean(typed).replace(/\t/g, ' ');
  if (columns === undefined) return `${label}${shown}`;
  const room = Math.max(0, columns - 1 - stringWidth(label));
  const atCursor = stringWidth(clean(typed.slice(0, cursor)).replace(/\t/g, ' '));
  const from = Math.max(0, atCursor - room);
  return truncateToWidth(`${label}${sliceByWidth(shown, from, from + room)}`, columns - 1, '');
}

/**
 * Cuts text into rows of at most `limit()` columns. A tab goes to the next stop of 8 columns and a wide character takes two. A row ends
 * only when the next character does not fit or a line feed ends it, so a text that fills a row exactly gets no empty row after it.
 * `emit` gets each row, and whether it goes on from the row before it on the same line.
 */
class RowCutter {
  private cells = '';
  private used = 0;
  private continued = false;

  constructor(
    private readonly limit: () => number,
    private readonly emit: (cells: string, continued: boolean) => void,
  ) {}

  add(text: string): void {
    for (let at = 0; at < text.length; ) {
      const character = characterAt(text, at);
      at += character.length;
      if (character === '\n') {
        this.newline();
      } else if (character === '\t') {
        const spaces = 8 - (this.used % 8);
        for (let space = 0; space < spaces; space += 1) this.cell(' ', 1);
      } else {
        this.cell(character, getCharWidth(character));
      }
    }
  }

  /** Ends the line and emits its row, empty or not. */
  newline(): void {
    this.emit(this.cells, this.continued);
    this.cells = '';
    this.used = 0;
    this.continued = false;
  }

  /** Emits the row being cut, if it holds anything. */
  flush(): void {
    if (this.cells !== '') this.newline();
  }

  private cell(text: string, width: number): void {
    if (this.cells !== '' && this.used + width > this.limit()) {
      this.emit(this.cells, this.continued);
      this.cells = '';
      this.used = 0;
      this.continued = true;
    }
    this.cells += text;
    this.used += width;
  }
}

/** The width of a stream that is a terminal, in columns; undefined when the stream has no usable width. */
function columnsOf(stream: object): number | undefined {
  const columns = (stream as { columns?: number }).columns;
  return typeof columns === 'number' && columns > 2 ? columns : undefined;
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
 * stop by the input, a signal or Ctrl+C; 1 when the agent could not start, stopped or exited, or the terminal failed.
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
  const queue: string[] = [];
  const questions: Question[] = [];
  const seenTools = new Set<string>();

  /** Set by endWorker, the one end of the worker: nothing is written after it. */
  let finished = false;
  let stopRun: (code: number) => void = () => undefined;
  const stopped = new Promise<number>((resolveStop) => {
    stopRun = resolveStop;
  });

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

  /** Columns of text per row: the pane width less the "| " in front. No limit when the output has no width. */
  const textColumns = (): number => {
    const columns = columnsOf(output);
    return columns === undefined ? Number.POSITIVE_INFINITY : columns - 2;
  };
  /** Agent text. A row is written when it ends, so no row is ever redrawn. */
  const agentRow = new RowCutter(textColumns, (cells) => screen.line(`| ${cells}`));
  /** A line that is not agent text. Its wrapped rows go on indented by two spaces. */
  const sayRow = new RowCutter(textColumns, (cells, continued) => screen.line(continued ? `  ${cells}` : cells));

  /** Writes the agent row being written, if it has text: before any other line, so the text stays in order. */
  const endRow = (): void => agentRow.flush();

  /** Writes a line that is not agent text, after the agent row being written. */
  const say = (text: string): void => {
    endRow();
    sayRow.add(clean(text));
    sayRow.newline();
  };

  const agentText = (raw: string): void => agentRow.add(clean(raw));

  /**
   * The one end of the worker. A terminal or adapter failure, a failed start, cancel_timeout and the stop signals all end here. The first
   * call writes the provider state and the exit code; later calls change nothing, so the order in which the events arrive cannot change
   * the result. The message, if any, replaces the tail: a pane that has stopped does not read as ready or busy.
   */
  const endWorker = (code: number, state: ProviderStateKind, reason: string, message?: string): void => {
    if (finished) return;
    writeState(state, reason);
    finished = true;
    screen.setTail('none');
    if (message !== undefined) say(message);
    stopRun(code);
  };

  const onUpdate = (params: unknown): void => {
    if (finished) return;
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

  // The unfinished input is set aside while a question waits: the answer is typed on an empty line, and the text comes back after it.
  // Only a terminal's line can be emptied with readline's keys; a line from a pipe is left as it is.
  let parked: string | undefined;
  const parkInput = (): void => {
    if (parked !== undefined || rl.line === '' || !isTerminal(input)) return;
    parked = rl.line;
    rl.write('', { ctrl: true, name: 'e' });
    rl.write('', { ctrl: true, name: 'u' });
    // Keys that leave the text on the line (a terminal that ignores them) set nothing aside.
    if (rl.line !== '') parked = undefined;
    screen.setInput(rl.line, rl.cursor);
  };
  /** Puts the set-aside text back on an empty line only, so typed text is never joined to it. Until the line is empty, it waits. */
  const restoreInput = (): void => {
    if (finished || questions.length > 0 || parked === undefined || rl.line !== '') return;
    const held = parked;
    parked = undefined;
    rl.write(held);
    screen.setInput(rl.line, rl.cursor);
  };

  /** Shows the question at the head of the queue: one question is on the pane at a time. */
  const showQuestion = (question: Question): void => {
    screen.setTail('none');
    parkInput();
    say(`Permission needed: ${question.title}. Type y or n and press Enter.`);
    screen.setTail('answer');
    writeState('waiting', 'permission');
  };

  /** Answers every question still open: the turn that asked them has ended or is being cancelled. */
  const settleQuestions = (answer: PermissionAnswer): void => {
    for (const question of questions.splice(0)) question.answer(answer);
    restoreInput();
  };

  // The question of a permission request: the answer comes from the next line typed into the pane. A request that arrives when no
  // turn is running, while the turn is being cancelled, or after the worker has ended, is answered as cancelled without a question.
  const ask = (params: PermissionParams): Promise<PermissionAnswer> =>
    new Promise((resolveAnswer) => {
      if (finished || !turnActive || cancelling) {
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
    screen.setTail('status');
    settleQuestions('cancel');
    fireCancel?.();
  };

  /** Adds an instruction to the queue; the turn loop takes it when the turn in progress ends. */
  const enqueue = (text: string): void => {
    if (queue.length >= QUEUE_LIMIT) {
      say('Queue full; instruction not accepted.');
      return;
    }
    queue.push(text);
    say(`Instruction received (${[...text].length} characters).`);
    wake?.();
    wake = undefined;
  };

  const onLine = (raw: string): void => {
    if (finished) return;
    const text = clean(raw);
    if (text.trim() === '') {
      // An empty line at a question sends the text set aside, so the draft is not lost behind the answer prompt.
      if (questions.length > 0 && parked !== undefined) {
        const held = parked;
        parked = undefined;
        enqueue(held);
      }
      return;
    }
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
          restoreInput();
        }
        return;
      }
    }
    enqueue(text);
    restoreInput();
  };

  // Registered after readline, so each key has been applied to rl.line when the input line is drawn.
  const onKeypress = (_text: string | undefined, key: { name?: string; ctrl?: boolean } | undefined): void => {
    if (key?.name === 'escape') {
      cancelTurn();
    } else if (key?.ctrl && key.name === 'c') {
      if (turnActive) cancelTurn();
      else endWorker(0, 'failed', 'worker_stopped');
    }
    screen.setInput(rl.line, rl.cursor);
  };
  const onSignal = (): void => endWorker(0, 'failed', 'worker_stopped');
  // A failing terminal or pane ends the worker; the adapter is closed in the finally block.
  const onStreamError = (): void => endWorker(1, 'failed', 'terminal_error');

  emitKeypressEvents(input);
  const rl = createInterface({ input, terminal: isTerminal(input) });
  rl.on('line', onLine);
  rl.on('close', () => endWorker(0, 'failed', 'worker_stopped'));
  rl.on('error', onStreamError);
  output.on('error', onStreamError);
  // Ctrl+C reaches the keypress listener; without a listener here readline would pause the input on it.
  rl.on('SIGINT', () => undefined);
  input.on('keypress', onKeypress);
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);

  const failStart = (error: unknown): void => {
    endWorker(
      1,
      'failed',
      'acp_start_failed',
      `The agent did not start: ${singleLine(messageOf(error))}\nSet OMC_TEAM_ACP=0 to run this worker in its own screen.`,
    );
  };

  const runPrompt = async (connection: AcpConnection, session: string, text: string): Promise<void> => {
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
        endWorker(1, 'failed', 'cancel_timeout', 'The agent did not stop; closing it.');
        return;
      }
    }
    turnActive = false;
    fireCancel = undefined;
    settleQuestions('cancel');
    if (finished) return;
    screen.setTail('none');
    endRow();
    if (!end.ok) {
      if (end.error instanceof AcpError && end.error.code === 'ACP_RPC_ERROR') {
        writeState('failed', 'provider_error');
        say(`Agent error: ${singleLine(messageOf(end.error))}`);
        return;
      }
      endWorker(1, 'failed', 'acp_adapter_exited', 'The agent exited.');
      return;
    }
    lastStop = end.stopReason;
    if (end.stopReason === 'refusal' || end.stopReason === 'max_tokens' || end.stopReason === 'max_turn_requests') {
      writeState('failed', end.stopReason);
    } else if (end.stopReason === 'cancelled') {
      writeState('idle', 'interrupted');
    } else {
      writeState('idle');
    }
  };

  const serve = async (): Promise<void> => {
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
      failStart(error);
      return;
    }
    live.connection = connection;
    // The adapter's exit ends the worker only while it waits for input. During a turn the turn's request fails and reports it.
    const adapterExit = connection.exited.then((): 'exited' => 'exited');
    if (finished) return;
    let session: string;
    try {
      session = await withDeadline(connection.newSession(cwd), startTimeoutMs, 'session/new');
      if (model !== undefined) await withDeadline(connection.setModel(session, model), startTimeoutMs, 'the model selection');
    } catch (error) {
      failStart(error);
      return;
    }
    if (finished) return;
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

    for (;;) {
      if (finished) return;
      if (queue.length === 0) {
        screen.setTail('prompt');
        const woke = await Promise.race([
          new Promise<'line'>((resolveWake) => {
            wake = () => resolveWake('line');
          }),
          adapterExit,
        ]);
        if (woke === 'exited') {
          endWorker(1, 'failed', 'acp_adapter_exited', 'The agent exited.');
          return;
        }
        continue;
      }
      const text = queue.shift() as string;
      await runPrompt(connection, session, text);
    }
  };

  try {
    screen.setTail('start');
    say(`omc acp worker: ${provider}`);
    // A failure that escapes serve ends the worker as well, with its own reason; every other end is in endWorker.
    void serve().catch((error: unknown) =>
      endWorker(1, 'failed', 'worker_error', `The worker failed: ${singleLine(messageOf(error))}`),
    );
    return await stopped;
  } finally {
    if (live.heartbeat) clearInterval(live.heartbeat);
    input.off('keypress', onKeypress);
    // A start still in progress is cancelled; the adapter is closed once it is up or stopped, so none is left running. It is closed
    // before the input, so a failing terminal cannot leave it running. The provider state is not written here: endWorker wrote it.
    if (live.connection) {
      await live.connection.close();
    } else if (live.opening) {
      startAbort.abort();
      await live.opening.then((connection) => connection.close(), () => undefined);
    }
    try {
      rl.close();
    } catch {
      // The terminal is gone; the adapter is already closed.
    }
    recordTurnEnd(recordCwd, record, false, lastStop);
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
  }
}
