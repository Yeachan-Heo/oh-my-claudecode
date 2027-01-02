/**
 * Voice calls: the call record, its store and the manager that drives a call through a provider. A call moves through
 * initiated, ringing, answered and ends as completed or failed. A call with no answer for the reaper time is failed with
 * the reason `stale`. Every change is appended to calls.jsonl as a full snapshot, so the file holds the whole history.
 * A fast or stream call also holds a live session in this process. The manager closes it in the same write that sets a final state.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { isLiveMode, type CallMode, type CallPolicy } from './config.js';

export type { CallMode };
export type CallState = 'initiated' | 'ringing' | 'answered' | 'completed' | 'failed';

export interface Utterance {
  at: string;
  who: 'callee' | 'agent' | 'owner';
  text: string;
}

export interface CallRecord {
  callId: string;
  provider: string;
  to: string;
  task: string;
  policy: CallPolicy;
  mode: CallMode;
  state: CallState;
  /** Set with `failed`: `stale`, `initiate: <reason>`, `turn: <reason>` or `provider: <reason>`. */
  failure?: string;
  providerCallId?: string;
  /** The provider has ended the connection, or was told to. A failed call without it can still be connected. */
  hungUp?: boolean;
  /** Unguessable part of the media WebSocket path, used by the realtime mode only. */
  streamSecret: string;
  createdAt: string;
  updatedAt: string;
  /** Owner steering notes, added to the brief of every later turn. */
  notes: string[];
  transcript: Utterance[];
  /** Gathers in a row that heard nothing on a classic call. */
  silentRounds?: number;
  /** Set when the owner's pane got the report. A call with this mark gets no second report. */
  reportedAt?: string;
  /** Set when a live call moved to classic: the mode it left, why, and when. */
  fallback?: Fallback;
  /** Why the owner's instructions could not be read for the last turn of a call that fell back. Cleared when they read again. */
  instructionsError?: string;
  /** The timing of each fast turn. Only calls that began in a live mode have it. */
  turns?: TurnTiming[];
}

export interface Fallback {
  from: CallMode;
  at: string;
  reason: string;
}

/** Times of one fast turn, in milliseconds from the callee's words. A turn that sent no text has no firstSentMs. */
export interface TurnTiming {
  firstTextMs?: number;
  firstSentMs?: number;
  totalMs: number;
  interrupted?: true;
}

export type SpokenLine = Pick<Utterance, 'who' | 'text'>;

/** What a live session leaves behind when it is closed. */
export interface LiveRest {
  /** Said, not yet in the record. */
  lines: SpokenLine[];
  /** Callee words with no reply yet. Not in lines. */
  unanswered: string | null;
  /** True: the greeting was not spoken. */
  opening: boolean;
  /** True: the callee did not hear the last reply, which the next turn says again. Set only when true. */
  unheard?: boolean;
  /** Timing of the reply in `lines`, when that reply is a turn of its own. Not set for the greeting. */
  timing?: TurnTiming;
}

/** The live session of a fast or stream call: the claude process and the line of the call, held by this process. */
export interface LiveCall {
  /** The reason, once the session cannot go on. */
  readonly failed: string | undefined;
  /** Says an owner line. The session writes the line to the record itself, through LiveCallWriter.recordTurn; the manager does not append it. Throws when the session is not connected or is switching, and when the line was said but its record write failed: the line must not be said again. */
  say(text: string): void;
  /** Synchronous and idempotent: a second call returns an empty rest. */
  close(): LiveRest;
}

/** What the live session of a fast or stream call writes to its record. Implemented by CallManager. */
export interface LiveCallWriter {
  get(callId: string): CallRecord;
  list(): CallRecord[];
  setState(callId: string, state: CallState, options?: { providerCallId?: string; failure?: string; hungUp?: boolean }): CallRecord;
  end(callId: string): Promise<CallRecord>;
  recordTurn(callId: string, lines: readonly SpokenLine[], timing?: TurnTiming): void;
  trimLastLine(callId: string, sent: string, heard: string): void;
}

/** A live session held by the manager, with the timer that reaps its call if nobody ends it. */
interface LiveEntry {
  live: LiveCall;
  timer: ReturnType<typeof setTimeout>;
}

/** The time limit of a stream call, in seconds, that the provider gets as its call length limit. Other calls get none. */
export const STREAM_TIME_LIMIT_SECONDS = 660;

const TERMINAL: readonly CallState[] = ['completed', 'failed'];
const UNANSWERED: readonly CallState[] = ['initiated', 'ringing'];

export class CallStore {
  constructor(private readonly file: string) {}

  /** The last snapshot of every call, by call id. */
  load(): Map<string, CallRecord> {
    const calls = new Map<string, CallRecord>();
    if (!existsSync(this.file)) return calls;
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      const record = JSON.parse(line) as CallRecord;
      calls.set(record.callId, record);
    }
    return calls;
  }

  save(record: CallRecord): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    appendFileSync(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }
}

/** A call as a provider addresses it: ours, and the provider's id once it has one. */
export interface CallTarget {
  callId: string;
  providerCallId: string;
}

/** What a provider needs to place a call. The answer address is built by the provider from its own settings. */
export interface CallProvider {
  readonly name: string;
  initiate(request: { callId: string; to: string; from?: string; timeLimitSeconds?: number }): Promise<{ providerCallId: string }>;
  hangup(target: CallTarget): Promise<void>;
  say(target: CallTarget, text: string): Promise<void>;
}

export interface ConsultInput {
  task: string;
  notes: readonly string[];
  transcript: readonly Utterance[];
  /** What the callee just said, or null when there is no new line. */
  heard: string | null;
  /** True for the first line of a call, when it has just been answered. Defaults to heard === null. */
  opening?: boolean;
  /** What the callee heard of the agent's last reply, when it was cut or not heard: '' = nothing. Undefined when there was no such reply. */
  previousHeard?: string;
  policy: CallPolicy;
  /** The owner's standing instructions. Set only on a turn of a call that fell back to classic from a live mode. */
  instructions?: string;
}

export interface CallManagerOptions {
  provider: CallProvider;
  store: CallStore;
  from?: string;
  defaultPolicy: CallPolicy;
  staleCallReaperSeconds: number;
  /** The longest one turn may run before the call ends as failed:turn. Defaults to TURN_LIMIT_MS. */
  turnLimitMs?: number;
  /** Writes the next spoken line of the agent. Runs only when the policy allows the agent to answer on its own. */
  consult: (input: ConsultInput) => Promise<string>;
  /** Opens the live session of a fast or stream call. Runs after the record is written and before the number is dialled. */
  openLive?: (record: CallRecord) => Promise<LiveCall>;
  /** Reads the owner's standing instructions. Throws when the file cannot be read; the turn then goes without them. */
  readInstructions?: () => string;
  now?: () => number;
  newId?: () => string;
}

/** A turn in flight for a call. It runs in the background until a webhook or the reply side takes its outcome. */
interface Turn {
  done: Promise<void>;
  outcome?: { spoken: string } | { error: string };
}

/** What a webhook finds of a call's turn. A ready or failed turn is taken once, so its line is spoken once. */
export type TurnState =
  | { state: 'none' }
  /** The webhook waited for a turn that another webhook took, or that owner speech dropped. The webhook starts no turn for it. */
  | { state: 'gone' }
  | { state: 'running' }
  | { state: 'ready'; spoken: string }
  | { state: 'failed'; error: string };

export class CallManager implements LiveCallWriter {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly turnLimitMs: number;
  private readonly turns = new Map<string, Turn>();
  private readonly lives = new Map<string, LiveEntry>();

  constructor(private readonly options: CallManagerOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => randomUUID());
    this.turnLimitMs = options.turnLimitMs ?? TURN_LIMIT_MS;
  }

  async initiate(input: { to: string; task: string; policy?: CallPolicy; mode?: CallMode }): Promise<CallRecord> {
    this.reap();
    if (input.mode !== undefined && isLiveMode(input.mode) && this.options.openLive === undefined) {
      throw new Error('live calls need the openLive option');
    }
    const at = this.stamp();
    let record: CallRecord = {
      callId: this.newId(),
      provider: this.options.provider.name,
      to: input.to,
      task: input.task,
      policy: input.policy ?? this.options.defaultPolicy,
      mode: input.mode ?? 'classic',
      state: 'initiated',
      streamSecret: randomBytes(24).toString('hex'),
      createdAt: at,
      updatedAt: at,
      notes: [],
      transcript: [],
    };
    // Written first: the callee can answer, and the webhook can look the call up, before the provider's reply arrives.
    this.options.store.save(record);
    let live: LiveCall | undefined;
    const openLive = this.options.openLive;
    if (isLiveMode(record.mode) && openLive !== undefined) {
      try {
        live = await openLive(record);
      } catch (error) {
        if (isMissingClaude(error)) {
          const failure = `initiate: claude is not installed (${reason(error)})`;
          this.write({ ...this.get(record.callId), state: 'failed', failure });
          throw new Error(failure);
        }
        const latest = this.get(record.callId);
        // A session that ended the call before it failed to open leaves the number undialled.
        if (TERMINAL.includes(latest.state)) return latest;
        record = this.write({
          ...latest,
          mode: 'classic',
          fallback: { from: record.mode, at: this.stamp(), reason: reason(error) },
        });
      }
    }
    if (live !== undefined) {
      const latest = this.get(record.callId);
      // The call may have ended while the session opened: then the number is not dialled.
      if (TERMINAL.includes(latest.state)) {
        live.close();
        return latest;
      }
      this.lives.set(record.callId, { live, timer: this.armReaper() });
    }
    let placed: { providerCallId: string };
    try {
      const timeLimit = record.mode === 'stream' ? { timeLimitSeconds: STREAM_TIME_LIMIT_SECONDS } : {};
      placed = await this.options.provider.initiate({ callId: record.callId, to: input.to, from: this.options.from, ...timeLimit });
    } catch (error) {
      const latest = this.get(record.callId);
      // A webhook that answered or ended the call proves that the provider placed it, although its reply was lost.
      if (latest.state === 'answered' || latest.state === 'completed') return latest;
      const failure = `initiate: ${reason(error)}`;
      this.write({ ...latest, state: 'failed', failure });
      // The call id lets the agent end the call with end_call if the provider placed it after all.
      throw new Error(`${failure} (call ${record.callId})`);
    }
    const latest = this.get(record.callId);
    // An id that a webhook has already bound names the call itself; the reply can carry only the id of the request.
    const bound = this.write({ ...latest, providerCallId: latest.providerCallId ?? placed.providerCallId });
    return TERMINAL.includes(bound.state) && !bound.hungUp ? this.hangUpLate(bound) : bound;
  }

  /**
   * Hangs up the leg that a webhook names for a call which ended before its id was bound, such as a call whose placing reply was
   * lost. The id is kept first, so a failed hangup can be retried by `end`.
   */
  async hangUpEndedLeg(callId: string, providerCallId: string): Promise<CallRecord> {
    const record = this.get(callId);
    if (record.hungUp) return record;
    return this.hangUpLate(this.write({ ...record, providerCallId: record.providerCallId ?? providerCallId }));
  }

  /** Hangs up a call that was ended before the provider's id was known. A failed hangup leaves it failed, so `end` can retry. */
  private async hangUpLate(record: CallRecord): Promise<CallRecord> {
    const { callId, providerCallId } = record;
    try {
      await this.options.provider.hangup({ callId, providerCallId: providerCallId! });
    } catch (error) {
      const latest = this.get(callId);
      if (latest.hungUp) return latest;
      // The process log names the call, never the number: the record in calls.jsonl keeps the number for end_call to retry.
      console.error(`[omc-voice] call ${callId}: hangup failed (${reason(error)}); end_call can retry it`);
      return this.write({ ...latest, state: 'failed', failure: latest.failure ?? `hangup: ${reason(error)}` });
    }
    return this.write({ ...this.get(callId), hungUp: true });
  }

  get(callId: string): CallRecord {
    this.reap();
    const record = this.options.store.load().get(callId);
    if (record === undefined) throw new Error(`no call ${callId}`);
    return record;
  }

  /** Moves a call to a new state from the provider or the receiver. A finished call only records that it was hung up. */
  setState(callId: string, state: CallState, options: { providerCallId?: string; failure?: string; hungUp?: boolean } = {}): CallRecord {
    const record = this.get(callId);
    if (TERMINAL.includes(record.state)) {
      const hungUp = options.hungUp === true && record.hungUp !== true;
      // A session this process still holds closes in this write, even when another writer has already ended the call.
      if (!hungUp && !this.lives.has(callId)) return record;
      return this.write(hungUp ? { ...record, hungUp: true } : record);
    }
    return this.write({
      ...record,
      state,
      hungUp: options.hungUp ?? record.hungUp,
      providerCallId: options.providerCallId ?? record.providerCallId,
      failure: state === 'failed' ? options.failure : undefined,
    });
  }

  /** Records that the owner's pane got the report of the call. */
  markReported(callId: string): void {
    this.write({ ...this.get(callId), reportedAt: this.stamp() });
  }

  /** Adds the owner's steering note; later turns read it with the brief. */
  steer(callId: string, note: string): CallRecord {
    const record = this.get(callId);
    if (TERMINAL.includes(record.state)) throw new Error(`call ${callId} is ${record.state}`);
    return this.write({ ...record, notes: [...record.notes, note] });
  }

  /**
   * One turn. The callee's words (null when the call has just been answered) go to the agent, which writes the next line
   * when the policy allows it. Returns the line to speak, or an empty string when the agent stays silent.
   */
  async hear(callId: string, heard: string | null, opening: boolean = heard === null): Promise<string> {
    const spoken = await this.draft(callId, heard, opening);
    if (spoken !== '') this.writeAgentLine(callId, spoken);
    return spoken;
  }

  /** The next line of an open call when the callee has said nothing new. The line is not written to the transcript: speakAgentLine does that. */
  continueCall(callId: string): Promise<string> {
    return this.draft(callId, null, false);
  }

  /** The callee's words go to the agent, which writes the line. Writes no agent line: the caller decides when it is written. */
  private async draft(callId: string, heard: string | null, opening: boolean, previousHeard?: string): Promise<string> {
    let record = this.speakable(callId);
    // The prompt adds the callee's words after the transcript, so the transcript passed on is the one before them.
    const before = record.transcript;
    if (heard !== null) record = this.append(record, 'callee', heard);
    if (record.policy === 'none') return '';
    const spoken = await this.options.consult({
      task: record.task,
      notes: record.notes,
      transcript: before,
      heard,
      opening,
      previousHeard,
      policy: record.policy,
      instructions: this.instructionsOf(record),
    });
    // The call may have ended while the agent wrote the line; a line is not written to a finished call.
    const current = this.get(callId);
    if (TERMINAL.includes(current.state)) throw new Error(`call ${callId} is ${current.state}`);
    return spoken;
  }

  /**
   * The owner's standing instructions for a turn of a call that fell back to classic. A file that cannot be read leaves the turn
   * without them, and the reason goes on the record. The text itself is never stored.
   */
  private instructionsOf(record: CallRecord): string | undefined {
    if (record.fallback === undefined || this.options.readInstructions === undefined) return undefined;
    try {
      const instructions = this.options.readInstructions();
      if (record.instructionsError !== undefined) this.write({ ...this.get(record.callId), instructionsError: undefined });
      return instructions;
    } catch (error) {
      const message = reason(error);
      if (record.instructionsError !== message) this.write({ ...this.get(record.callId), instructionsError: message });
      return undefined;
    }
  }

  private writeAgentLine(callId: string, text: string): void {
    const current = this.get(callId);
    if (TERMINAL.includes(current.state)) throw new Error(`call ${callId} is ${current.state}`);
    this.append(current, 'agent', text);
  }

  /**
   * Starts the call's turn in the background, unless one is already running or waiting to be taken: a repeated webhook starts
   * no second turn. The promise settles once the turn has an outcome and never rejects.
   */
  startTurn(callId: string, heard: string | null, previousHeard?: string, opening = heard === null && previousHeard === undefined): Promise<void> {
    const current = this.turns.get(callId);
    if (current !== undefined) return current.done;
    const turn: Turn = { done: Promise.resolve() };
    turn.done = withTurnLimit(this.draft(callId, heard, opening, previousHeard), this.turnLimitMs).then(
      (spoken) => {
        turn.outcome = { spoken };
      },
      (error: unknown) => {
        turn.outcome = { error: reason(error) };
      },
    );
    this.turns.set(callId, turn);
    return turn.done;
  }

  /** Waits up to waitMs for the call's turn, then takes its outcome if it has one. A taken outcome is gone, so a line is spoken once. */
  async takeTurn(callId: string, waitMs = 0): Promise<TurnState> {
    const turn = this.turns.get(callId);
    if (turn === undefined) return { state: 'none' };
    if (turn.outcome === undefined) await settleWithin(turn.done, waitMs);
    // The turn was taken or dropped while this webhook waited: it is no longer this call's turn, and its line is not ours to speak.
    if (this.turns.get(callId) !== turn) return { state: 'gone' };
    if (turn.outcome === undefined) return { state: 'running' };
    this.turns.delete(callId);
    if ('error' in turn.outcome) return { state: 'failed', error: turn.outcome.error };
    const { spoken } = turn.outcome;
    const current = this.get(callId);
    if (TERMINAL.includes(current.state)) return { state: 'failed', error: `call is ${current.state}` };
    // The agent line is written when a webhook takes it, so a turn dropped by owner speech leaves no line behind.
    if (spoken !== '') this.append(current, 'agent', spoken);
    return { state: 'ready', spoken };
  }

  /** Counts the gathers in a row that heard nothing, or clears the count when the callee spoke. Returns the count. */
  silence(callId: string, spoke: boolean): number {
    const record = this.get(callId);
    const silentRounds = spoke ? 0 : (record.silentRounds ?? 0) + 1;
    this.write({ ...record, silentRounds });
    return silentRounds;
  }

  /**
   * The realtime session asks the agent a question (agent_consult). Refused when the call's policy is none. The answer goes
   * back to the session and is not written to the transcript, which the session does not produce.
   */
  async consult(callId: string, question: string): Promise<string> {
    const record = this.get(callId);
    if (TERMINAL.includes(record.state)) throw new Error(`call ${callId} is ${record.state}`);
    if (record.policy === 'none') throw new Error('agent_consult is refused: the call policy is none');
    return this.options.consult({
      task: record.task,
      notes: record.notes,
      transcript: record.transcript,
      heard: question,
      opening: false,
      policy: record.policy,
    });
  }

  /** Speaks a line on the call through the provider, without writing it to the transcript. */
  async sayOnCall(callId: string, text: string): Promise<void> {
    const record = this.speakable(callId);
    if (record.providerCallId === undefined) throw new Error(`call ${callId} is not connected yet`);
    await this.options.provider.say({ callId, providerCallId: record.providerCallId }, text);
    // The line replaced the call's TwiML: a turn still in flight is dropped with its line, and the silent rounds start again.
    this.turns.delete(callId);
    this.write({ ...this.get(callId), silentRounds: 0 });
  }

  /** Speaks the agent's line on the call. The transcript gets the line only after the provider accepted it. */
  async speakAgentLine(callId: string, text: string): Promise<void> {
    await this.sayOnCall(callId, text);
    this.writeAgentLine(callId, text);
  }

  /** An open call that takes single lines. On a realtime call a line would replace the media stream and so end the call. */
  private speakable(callId: string): CallRecord {
    const record = this.get(callId);
    if (TERMINAL.includes(record.state)) throw new Error(`call ${callId} is ${record.state}`);
    if (record.mode === 'realtime') throw new Error(`call ${callId} is realtime: its live session does the talking, so no line can be spoken on it`);
    if (isLiveMode(record.mode)) throw new Error(`call ${callId} is ${record.mode}: its live session does the talking, so no line can be spoken on it`);
    return record;
  }

  /** Says the owner's own line on the call, verbatim, and records it as the owner's. A live call says it through its live session. */
  async speak(callId: string, text: string): Promise<CallRecord> {
    const record = this.get(callId);
    if (!isLiveMode(record.mode)) {
      await this.sayOnCall(callId, text);
      return this.append(this.get(callId), 'owner', text);
    }
    if (TERMINAL.includes(record.state)) throw new Error(`call ${callId} is ${record.state}`);
    const entry = this.lives.get(callId);
    if (entry === undefined) throw new Error(`call ${callId} has no live session in this process`);
    entry.live.say(text);
    return this.get(callId);
  }

  /**
   * Hangs up and marks the call completed. A failed call that can still be connected is hung up too, and stays failed.
   * A failed hangup leaves the call as it was, unless a webhook has recorded the hangup in the meantime: then the call is ended.
   */
  async end(callId: string): Promise<CallRecord> {
    const record = this.get(callId);
    if (record.state === 'completed' || record.hungUp) return record;
    if (record.providerCallId === undefined) {
      return record.state === 'failed' ? record : this.write({ ...record, state: 'completed' });
    }
    // A webhook can bind a new id while the provider hangs up (Plivo: the request id of a ringing call, then the call UUID).
    // Each id is hung up once; an id that the webhook repeats is not hung up again, so the loop ends.
    // A failed hangup moves on only to a new id; without one, the error goes on to the caller, unless a webhook has already
    // recorded the hangup: then the call is ended and the failed request is not an error.
    const hungUpIds = new Set<string>();
    const freshId = (): string | undefined => {
      const current = this.get(callId);
      if (current.hungUp || current.providerCallId === undefined || hungUpIds.has(current.providerCallId)) return undefined;
      return current.providerCallId;
    };
    let next: string | undefined = record.providerCallId;
    while (next !== undefined) {
      hungUpIds.add(next);
      try {
        await this.options.provider.hangup({ callId, providerCallId: next });
      } catch (error) {
        if (this.get(callId).hungUp) break;
        if (freshId() === undefined) throw error;
      }
      next = freshId();
    }
    const latest = this.get(callId);
    return this.write({ ...latest, state: latest.state === 'failed' ? 'failed' : 'completed', hungUp: true });
  }

  /** Why the live session of a live call cannot go on. A live call that this process holds no session for is reported too. */
  liveFailure(callId: string): string | undefined {
    const entry = this.lives.get(callId);
    if (entry !== undefined) return entry.live.failed;
    const record = this.get(callId);
    return isLiveMode(record.mode) && !TERMINAL.includes(record.state) ? 'no live session in this process' : undefined;
  }

  /** The ids of the calls whose live session this process holds. */
  liveCallIds(): string[] {
    return [...this.lives.keys()];
  }

  /** Adds the lines a fast turn spoke, with the turn's timing. */
  recordTurn(callId: string, lines: readonly SpokenLine[], timing?: TurnTiming): void {
    const record = this.get(callId);
    if (TERMINAL.includes(record.state)) throw new Error(`call ${callId} is ${record.state}`);
    this.write({
      ...record,
      transcript: [...record.transcript, ...toUtterances(lines, this.stamp())],
      turns: timing === undefined ? record.turns : [...(record.turns ?? []), timing],
    });
  }

  /** Shortens the agent's last line to what the callee heard before an interrupt. A line nobody heard is dropped. */
  trimLastLine(callId: string, sent: string, heard: string): void {
    const record = this.get(callId);
    const last = record.transcript[record.transcript.length - 1];
    if (last === undefined || last.who !== 'agent' || last.text !== sent) return;
    const transcript = record.transcript.slice(0, -1);
    if (heard !== '') transcript.push({ ...last, text: heard });
    this.write({ ...record, transcript });
  }

  /**
   * Moves a live call to classic. One write sets the mode, the fallback, and the lines and timing the live session left behind. Then a turn
   * starts: with the unanswered callee line, or as the opening when the greeting was not spoken, or, when the callee did not hear the last reply, to say it again. Otherwise the call only listens.
   * A call that is not fast, or has ended, is returned unchanged.
   */
  fallBackToClassic(callId: string, cause: string): CallRecord {
    const record = this.get(callId);
    if (!isLiveMode(record.mode) || TERMINAL.includes(record.state)) return record;
    const rest = this.closeLive(callId) ?? { lines: [], unanswered: null, opening: false };
    const at = this.stamp();
    const next = this.write({
      ...record,
      mode: 'classic',
      fallback: { from: record.mode, at, reason: cause },
      silentRounds: 0,
      transcript: [...record.transcript, ...toUtterances(rest.lines, at)],
      turns: rest.timing === undefined ? record.turns : [...(record.turns ?? []), rest.timing],
    });
    // A reply the callee did not hear is said again: the turn is told so, with the unanswered line or alone.
    const previousHeard = rest.unheard === true ? '' : undefined;
    if (rest.unanswered !== null) void this.startTurn(callId, rest.unanswered, previousHeard, rest.opening);
    else if (rest.opening) void this.startTurn(callId, null, previousHeard, true);
    else if (previousHeard !== undefined) void this.startTurn(callId, null, previousHeard);
    return next;
  }

  /** Every call, in the order they were first written, after the reaper has run. */
  list(): CallRecord[] {
    this.reap();
    return [...this.options.store.load().values()];
  }

  /** Marks the calls that nobody answered within the reaper time as failed:stale. Returns how many. */
  reap(): number {
    const limit = this.options.staleCallReaperSeconds * 1000;
    let reaped = 0;
    for (const record of this.options.store.load().values()) {
      if (!UNANSWERED.includes(record.state)) continue;
      const age = this.now() - Date.parse(record.createdAt);
      if (age <= limit) continue;
      this.write({ ...record, state: 'failed', failure: 'stale' });
      reaped += 1;
    }
    return reaped;
  }

  private append(record: CallRecord, who: Utterance['who'], text: string): CallRecord {
    return this.write({ ...record, transcript: [...record.transcript, { at: this.stamp(), who, text }] });
  }

  /** The one place that writes a call. A final state closes its live session, and the lines the session left go in the same write. */
  private write(record: CallRecord): CallRecord {
    const stamp = this.stamp();
    let next = { ...record, updatedAt: stamp };
    if (TERMINAL.includes(next.state)) {
      const rest = this.closeLive(next.callId);
      if (rest !== undefined) {
        const unsaved = rest.unanswered === null ? rest.lines : [...rest.lines, { who: 'callee' as const, text: rest.unanswered }];
        const turns = rest.timing === undefined ? next.turns : [...(next.turns ?? []), rest.timing];
        next = { ...next, transcript: [...next.transcript, ...toUtterances(unsaved, stamp)], turns };
      }
    }
    this.options.store.save(next);
    return next;
  }

  /** Closes the live session of a call, if this process holds one, and returns what it left behind. */
  private closeLive(callId: string): LiveRest | undefined {
    const entry = this.lives.get(callId);
    if (entry === undefined) return undefined;
    this.lives.delete(callId);
    clearTimeout(entry.timer);
    return entry.live.close();
  }

  /**
   * Starts the reaper of a live session. It runs once, one second after the reaper time, when the call is past the limit.
   * It is unref'd so that it does not keep the process alive.
   */
  private armReaper(): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.reap(), this.options.staleCallReaperSeconds * 1000 + 1000);
    timer.unref();
    return timer;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }
}

/** The text the owner's panel receives: the state and the transcript, in order. Live calls add their fallback and turn times. */
export function formatCallReport(record: CallRecord): string {
  const state = record.failure !== undefined ? `${record.state}:${record.failure}` : record.state;
  const lines = [`Voice call ${record.callId} to ${record.to}: ${state}.`, `Task: ${record.task}`];
  if (isLiveMode(record.mode) || record.fallback !== undefined) {
    if (record.fallback !== undefined) lines.push(`Fallback: ${record.fallback.from} to classic at ${record.fallback.at}: ${record.fallback.reason}.`);
    if (record.instructionsError !== undefined) lines.push(`Owner instructions not read: ${record.instructionsError}.`);
    lines.push(turnsLine(record.turns ?? []));
    lines.push('Turn times end at the first text sent to the provider. They do not include speech recognition or the voice of the provider.');
  }
  for (const line of record.transcript) lines.push(`- ${line.who}: ${line.text}`);
  return lines.join('\n');
}

export function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when the claude program could not be started because it is not on the PATH. */
function isMissingClaude(error: unknown): boolean {
  const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
  return code === 'ENOENT' && typeof syscall === 'string' && syscall.startsWith('spawn');
}

function toUtterances(lines: readonly SpokenLine[], at: string): Utterance[] {
  return lines.map(({ who, text }) => ({ at, who, text }));
}

/** The count of turns, then the median and the 95th percentile of the time to the first text sent, when a turn sent any. */
function turnsLine(turns: readonly TurnTiming[]): string {
  const head = `Turns: ${turns.length}.`;
  const sent = turns.flatMap((turn) => (turn.firstSentMs === undefined ? [] : [turn.firstSentMs])).sort((a, b) => a - b);
  if (sent.length === 0) return head;
  const middle = sent.length >> 1;
  const median = sent.length % 2 === 1 ? sent[middle] : (sent[middle - 1] + sent[middle]) / 2;
  const p95 = sent[Math.ceil(0.95 * sent.length) - 1];
  return `${head} Time to first text sent: median ${seconds(median)}, p95 ${seconds(p95)}.`;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/** How long a telephony webhook waits for its turn before it answers with a pause and asks again. Twilio times out at 15 s. */
export const WEBHOOK_WAIT_MS = 10_000;

/** The longest one turn may run. Past it the call ends as failed:turn, with this limit as the reason. */
export const TURN_LIMIT_MS = 120_000;

/** Rejects when the work runs past the limit. The timer is cleared when the work settles. */
async function withTurnLimit<T>(work: Promise<T>, limitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the turn took longer than ${limitMs / 1000} s`)), limitMs);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves when the work settles or after ms, whichever comes first. Never rejects. */
async function settleWithin(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A provider that places no calls. It records what it was asked, so the flow runs end to end without an account. The name is
 * the provider the call row carries; a provider's webhooks accept only the calls of that provider.
 */
export class MockProvider implements CallProvider {
  readonly calls = new Map<string, { to: string; said: string[]; hungUp: boolean }>();

  constructor(readonly name: string = 'mock') {}

  async initiate(request: { callId: string; to: string }): Promise<{ providerCallId: string }> {
    const providerCallId = `mock-${request.callId}`;
    this.calls.set(providerCallId, { to: request.to, said: [], hungUp: false });
    return { providerCallId };
  }

  async hangup(target: CallTarget): Promise<void> {
    const call = this.calls.get(target.providerCallId);
    if (call === undefined) throw new Error('mock call not found');
    call.hungUp = true;
  }

  async say(target: CallTarget, text: string): Promise<void> {
    const call = this.calls.get(target.providerCallId);
    if (call === undefined) throw new Error('mock call not found');
    call.said.push(text);
  }
}
