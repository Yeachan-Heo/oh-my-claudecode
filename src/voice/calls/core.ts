/**
 * Voice calls: the call record, its store and the manager that drives a call through a provider. A call moves through
 * initiated, ringing, answered and ends as completed or failed. A call with no answer for the reaper time is failed with
 * the reason `stale`. Every change is appended to calls.jsonl as a full snapshot, so the file holds the whole history.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type { CallPolicy } from './config.js';

export type CallState = 'initiated' | 'ringing' | 'answered' | 'completed' | 'failed';
export type CallMode = 'classic' | 'realtime';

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
}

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
  initiate(request: { callId: string; to: string; from?: string }): Promise<{ providerCallId: string }>;
  hangup(target: CallTarget): Promise<void>;
  say(target: CallTarget, text: string): Promise<void>;
}

export interface ConsultInput {
  task: string;
  notes: readonly string[];
  transcript: readonly Utterance[];
  /** What the callee just said, or null when the call has just been answered. */
  heard: string | null;
  policy: CallPolicy;
}

export interface CallManagerOptions {
  provider: CallProvider;
  store: CallStore;
  from?: string;
  defaultPolicy: CallPolicy;
  staleCallReaperSeconds: number;
  /** Writes the next spoken line of the agent. Runs only when the policy allows the agent to answer on its own. */
  consult: (input: ConsultInput) => Promise<string>;
  now?: () => number;
  newId?: () => string;
}

export class CallManager {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly options: CallManagerOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => randomUUID());
  }

  async initiate(input: { to: string; task: string; policy?: CallPolicy; mode?: CallMode }): Promise<CallRecord> {
    this.reap();
    const at = this.stamp();
    const record: CallRecord = {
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
    let placed: { providerCallId: string };
    try {
      placed = await this.options.provider.initiate({ callId: record.callId, to: input.to, from: this.options.from });
    } catch (error) {
      const latest = this.get(record.callId);
      // A webhook that answered or ended the call proves that the provider placed it, although its reply was lost.
      if (latest.state === 'answered' || latest.state === 'completed') return latest;
      const failure = `initiate: ${reason(error)}`;
      this.write({ ...latest, state: 'failed', failure });
      throw new Error(failure);
    }
    const latest = this.get(record.callId);
    // An id that a webhook has already bound names the call itself; the reply can carry only the id of the request.
    const bound = this.write({ ...latest, providerCallId: latest.providerCallId ?? placed.providerCallId });
    return TERMINAL.includes(bound.state) && !bound.hungUp ? this.hangUpLate(bound) : bound;
  }

  /** Hangs up a call that was ended before the provider's id was known. A failed hangup leaves it failed, so `end` can retry. */
  private async hangUpLate(record: CallRecord): Promise<CallRecord> {
    const { callId, providerCallId } = record;
    try {
      await this.options.provider.hangup({ callId, providerCallId: providerCallId! });
    } catch (error) {
      const latest = this.get(callId);
      return latest.hungUp ? latest : this.write({ ...latest, state: 'failed', failure: latest.failure ?? `hangup: ${reason(error)}` });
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
      return options.hungUp && !record.hungUp ? this.write({ ...record, hungUp: true }) : record;
    }
    return this.write({
      ...record,
      state,
      hungUp: options.hungUp ?? record.hungUp,
      providerCallId: options.providerCallId ?? record.providerCallId,
      failure: state === 'failed' ? options.failure : undefined,
    });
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
  async hear(callId: string, heard: string | null): Promise<string> {
    let record = this.speakable(callId);
    if (heard !== null) record = this.append(record, 'callee', heard);
    if (record.policy === 'none') return '';
    const spoken = await this.options.consult({
      task: record.task,
      notes: record.notes,
      transcript: record.transcript,
      heard,
      policy: record.policy,
    });
    this.append(this.get(callId), 'agent', spoken);
    return spoken;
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
      policy: record.policy,
    });
  }

  /** Speaks a line on the call through the provider, without writing it to the transcript. */
  async sayOnCall(callId: string, text: string): Promise<void> {
    const record = this.speakable(callId);
    if (record.providerCallId === undefined) throw new Error(`call ${callId} is not connected yet`);
    await this.options.provider.say({ callId, providerCallId: record.providerCallId }, text);
  }

  /** An open call that takes single lines. On a realtime call a line would replace the media stream and so end the call. */
  private speakable(callId: string): CallRecord {
    const record = this.get(callId);
    if (TERMINAL.includes(record.state)) throw new Error(`call ${callId} is ${record.state}`);
    if (record.mode === 'realtime') throw new Error(`call ${callId} is realtime: its live session does the talking, so no line can be spoken on it`);
    return record;
  }

  /** Says the owner's own line on the call, verbatim, and records it as the owner's. */
  async speak(callId: string, text: string): Promise<CallRecord> {
    await this.sayOnCall(callId, text);
    return this.append(this.get(callId), 'owner', text);
  }

  /**
   * Hangs up and marks the call completed. A failed call that can still be connected is hung up too, and stays failed.
   * A failed hangup leaves the call as it was.
   */
  async end(callId: string): Promise<CallRecord> {
    const record = this.get(callId);
    if (record.state === 'completed' || record.hungUp) return record;
    if (record.providerCallId === undefined) {
      return record.state === 'failed' ? record : this.write({ ...record, state: 'completed' });
    }
    await this.options.provider.hangup({ callId, providerCallId: record.providerCallId });
    // A webhook can change the call while the provider hangs up.
    const latest = this.get(callId);
    return this.write({ ...latest, state: latest.state === 'failed' ? 'failed' : 'completed', hungUp: true });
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

  private write(record: CallRecord): CallRecord {
    const next = { ...record, updatedAt: this.stamp() };
    this.options.store.save(next);
    return next;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }
}

/** The text the owner's panel receives: the state and the transcript, in order. */
export function formatCallReport(record: CallRecord): string {
  const state = record.failure !== undefined ? `${record.state}:${record.failure}` : record.state;
  const lines = [`Voice call ${record.callId} to ${record.to}: ${state}.`, `Task: ${record.task}`];
  for (const line of record.transcript) lines.push(`- ${line.who}: ${line.text}`);
  return lines.join('\n');
}

export function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
