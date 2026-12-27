/**
 * Voice calls over a Twilio media stream with live speech both ways: the call session of the stream mode. The ears (speech
 * in), the mouth (speech out) and the agent are passed in; this module joins them into one call. Twilio's media messages
 * carry the callee's audio in and the speech out, and the marks say when speech has been heard. Speech sounds in queue order,
 * and only the head of the queue is on the line, so at most one utterance is open there. The session changes the call only
 * through the LiveCallWriter; the manager writes the record. A connection is admitted once per call, while the call is open,
 * with the unguessable secret of the path, and its start message must carry the call sid of the record.
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { CallRecord, LiveCall, LiveCallWriter, LiveRest, SpokenLine, TurnTiming } from './core.js';
import { reason } from './core.js';
import type { FastAgent, FastReply, FastTurn, FastTurnInput, StartFastAgent } from './fast-agent.js';
import type { Ears, EarsEvents, Mouth, OpenEars, Utterance as Speech } from './stream-ports.js';
import { openStreamLine, type StreamLine } from './stream-line.js';
import { STREAM_PATH_PREFIX } from './twilio.js';
import { acceptWebSocket, type WsConnection } from './ws.js';

export interface StreamDeps {
  manager: LiveCallWriter;
  model: string;
  language: string;
  startAgent: StartFastAgent;
  openMouth: () => Promise<Mouth>;
  openEars: OpenEars;
  /** Length of one silent period. Defaults to 10 s; three in a row end the call. */
  silenceMs?: number;
  /** How long a failed call waits for Twilio's action before it is failed and hung up. Defaults to 15 s. */
  handoverMs?: number;
  /** Time from the start of the stream to the end of the call. Defaults to 10 min. */
  maxCallMs?: number;
}

export interface StreamCalls {
  /** Starts the agent and the mouth of a call and sets up the greeting, which sounds once the stream starts. Refuses policy none. */
  open(record: CallRecord): Promise<LiveCall>;
  /** Upgrade handler for the stream path. A wrong secret or a second connection is refused. */
  upgrade: (pathname: string, request: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

const DEFAULT_SILENCE_MS = 10_000;
const DEFAULT_HANDOVER_MS = 15_000;
const DEFAULT_MAX_CALL_MS = 600_000;
/** Silent periods in a row that end the call. */
const SILENT_PERIODS_LIMIT = 3;
const CLOSE_NORMAL = 1000;
/** Close code for a connection whose start message names another call. */
const CLOSE_POLICY = 1008;
const SILENT: Report = { heardMs: 0, sentMs: 0 };

type Report = ReturnType<StreamLine['clear']>;
type TurnKind = 'greeting' | 'answer' | 'owner';

interface Limits {
  silenceMs: number;
  handoverMs: number;
  maxCallMs: number;
}

/** One piece of speech in the queue: the greeting, a reply to callee words, or an owner line. Speech sounds in queue order. */
interface Turn {
  readonly kind: TurnKind;
  /** The callee words this turn answers. Null for the greeting and owner lines. */
  readonly heard: string | null;
  /** May sound: the greeting and owner lines at once, a reply once the callee's line has ended. */
  go: boolean;
  readonly speech: Speech;
  fast?: FastTurn;
  /** Text written to the mouth, in order. */
  text: string;
  /** Audio made before the turn may sound. */
  held: Int16Array[];
  /** Set once the turn is on the line. Only the head of the queue is. */
  sounding: boolean;
  /** Set once audio of this turn has been sent to the line. */
  audioSent: boolean;
  /** Set once the mouth has finished the speech. */
  done: boolean;
  /** Set when the turn is stopped: no more text, audio or mark goes out for it. */
  stopped: boolean;
  markSent: boolean;
  result?: FastReply;
  firstSentAt?: number;
  /** The previous cut the agent was told about in this turn. Given back when the turn is stopped before it sounds. */
  previousHeard?: string;
  readonly startedAt: number;
}

/** One call's session: the agent, the mouth, the ears and the Twilio connection. The manager holds it as the live call. */
class StreamSession implements LiveCall {
  private readonly queue: Turn[] = [];
  private readonly ownerLines: string[] = [];
  /** Callee audio that came before the ears were open. */
  private readonly pendingAudio: Buffer[] = [];
  private readonly events: EarsEvents;
  private connection: WsConnection | undefined = undefined;
  private attached = false;
  private ready = false;
  private closed = false;
  private failure: string | undefined = undefined;
  private line: StreamLine | undefined = undefined;
  private ears: Ears | undefined = undefined;
  /** Callee words with no reply yet. */
  private owed: string | null = null;
  /** What the callee heard of the last reply that was cut. Given to the next agent turn. */
  private cutHeard: string | undefined = undefined;
  private calleeSpeaking = false;
  private silentPeriods = 0;
  private notesSeen = 0;
  private greetingSpoken = false;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private maxTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private handoverTimer: ReturnType<typeof setTimeout> | undefined = undefined;

  constructor(
    private readonly deps: StreamDeps,
    private readonly limits: Limits,
    readonly callId: string,
    private readonly agent: FastAgent,
    private readonly mouth: Mouth,
    private readonly forget: () => void,
  ) {
    agent.onExit((why) => this.fail(`agent: ${why}`));
    this.events = {
      started: () => this.onCalleeSpeaking(),
      likelyEnded: (text) => this.onLikelyEnded(text),
      resumed: () => this.onCalleeSpeaking(),
      ended: (text) => this.onEnded(text),
      dropped: () => this.onDropped(),
      failed: (why) => this.fail(`ears: ${why}`),
    };
  }

  get failed(): string | undefined {
    return this.failure;
  }

  /** Starts the greeting. Its audio waits for the start of the stream. */
  greet(): void {
    this.startAgentTurn('greeting', null, true);
  }

  /** Whether a Twilio connection may attach now: one only, and only while the call is open. */
  admits(): boolean {
    if (this.attached || this.closed || this.failure !== undefined) return false;
    const { state } = this.deps.manager.get(this.callId);
    return state !== 'completed' && state !== 'failed';
  }

  attach(connection: WsConnection): void {
    this.connection = connection;
    this.attached = true;
    connection.on('message', (text: string) => this.onMessage(text));
    connection.on('close', () => this.onConnectionClosed());
  }

  /** Says an owner line. It sounds after the speech already on the line; callee words over it are answered after it. */
  say(text: string): void {
    if (this.closed) throw new Error('the call has ended');
    if (this.failure !== undefined) throw new Error('the call has failed');
    if (!this.ready) throw new Error('the call is not connected yet');
    if (text.trim() === '') throw new Error('the line is empty');
    for (const turn of [...this.queue]) {
      if (turn.kind === 'answer' && !turn.sounding) this.giveBack(turn);
    }
    this.ownerLines.push(text);
    const turn = this.newTurn('owner', null, true);
    turn.text = text;
    turn.speech.write(text);
    turn.speech.end();
    this.advance();
    this.refresh();
  }

  /** Stops the call here. Synchronous and idempotent. The rest is what was said and is not recorded yet, the callee words with no reply, and whether the greeting was not spoken. */
  close(): LiveRest {
    if (this.closed) return { lines: [], unanswered: null, opening: false };
    this.closed = true;
    const lines: SpokenLine[] = [];
    for (const turn of this.queue.splice(0)) {
      if (turn.sounding && turn.audioSent) {
        const report = this.line?.clear() ?? SILENT;
        lines.push(...spokenLines(turn, heardWords(turn.text, report)));
      } else if (turn.kind === 'owner') {
        lines.push(...spokenLines(turn, turn.text));
      } else if (turn.kind === 'answer') {
        this.owed = joinWords(this.owed, turn.heard);
      }
      stopTurn(turn);
    }
    const unanswered = this.owed;
    this.owed = null;
    this.clearTimers();
    this.stopEars();
    this.line?.close();
    this.agent.close();
    this.connection?.close(CLOSE_NORMAL);
    this.forget();
    return { lines, unanswered, opening: !this.greetingSpoken };
  }

  private onMessage(text: string): void {
    if (this.closed) return;
    const message = parseMessage(text);
    if (message === undefined) {
      this.fail('twilio: malformed message');
      return;
    }
    try {
      this.dispatch(message);
    } catch (error) {
      this.fail(reason(error));
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    switch (message.event) {
      case 'start':
        this.onStart(objectOf(message.start));
        return;
      case 'media':
        this.onMedia(objectOf(message.media).payload);
        return;
      case 'mark':
        this.line?.markReceived(stringOf(objectOf(message.mark).name));
        return;
      case 'stop':
        this.onStop();
        return;
      default:
        return;
    }
  }

  private onStart(start: Record<string, unknown>): void {
    if (this.ready || this.closed || this.failure !== undefined) return;
    const connection = this.connection;
    if (connection === undefined) return;
    if (stringOf(start.callSid) !== this.deps.manager.get(this.callId).providerCallId) {
      this.fail('twilio: the call sid does not match the call', CLOSE_POLICY);
      return;
    }
    const streamSid = stringOf(start.streamSid);
    if (streamSid === '') {
      this.fail('twilio: the stream has no sid');
      return;
    }
    this.ready = true;
    this.deps.manager.setState(this.callId, 'answered');
    this.line = openStreamLine(connection, streamSid);
    this.maxTimer = setTimeout(() => this.endCall(), this.limits.maxCallMs);
    this.deps.openEars(this.deps.language, this.events).then(
      (ears) => this.onEars(ears),
      (error: unknown) => this.fail(`ears: ${reason(error)}`),
    );
    this.advance();
    this.refresh();
  }

  private onEars(ears: Ears): void {
    if (this.closed || this.failure !== undefined) {
      ears.close();
      return;
    }
    this.ears = ears;
    for (const audio of this.pendingAudio.splice(0)) ears.hear(audio);
  }

  /** Every callee audio message goes to the ears at once, while the agent speaks as well. */
  private onMedia(payload: unknown): void {
    if (typeof payload !== 'string' || this.closed || this.failure !== undefined) return;
    const audio = Buffer.from(payload, 'base64');
    if (this.ears === undefined) this.pendingAudio.push(audio);
    else this.ears.hear(audio);
  }

  private onStop(): void {
    if (this.closed || this.failure !== undefined) return;
    this.deps.manager.setState(this.callId, 'completed', { hungUp: true });
  }

  private onConnectionClosed(): void {
    this.connection = undefined;
    if (this.closed || this.failure !== undefined) return;
    this.fail('twilio: the connection closed');
  }

  /**
   * Ends the speech and the listening, and closes the stream. Once the stream was attached, the handover timer fails the call
   * unless Twilio's action changes it first. Before any stream attached, no timer starts: the call keeps its state, and the
   * manager reads the failure from `failed`, as relay.ts does while the call still rings.
   */
  private fail(failure: string, code = CLOSE_NORMAL): void {
    if (this.closed || this.failure !== undefined) return;
    this.failure = failure;
    for (const turn of this.queue) stopTurn(turn);
    this.stopEars();
    this.clearSilence();
    this.clearMax();
    if (this.attached) this.handoverTimer = setTimeout(() => this.handoverExpired(), this.limits.handoverMs);
    this.connection?.close(code);
  }

  private handoverExpired(): void {
    this.handoverTimer = undefined;
    if (this.closed || this.failure === undefined) return;
    const { state } = this.deps.manager.get(this.callId);
    if (state === 'completed' || state === 'failed') return;
    this.deps.manager.setState(this.callId, 'failed', { failure: `stream: ${this.failure}` });
    this.endCall();
  }

  private stopEars(): void {
    this.ears?.close();
    this.ears = undefined;
    this.pendingAudio.length = 0;
  }

  /** Callee words began, or the callee resumed. A sounding reply is cut at once; replies that have not sounded give their words back. */
  private onCalleeSpeaking(): void {
    if (this.closed || this.failure !== undefined) return;
    this.calleeSpeaking = true;
    const head = this.queue[0];
    if (head !== undefined && head.kind === 'answer' && head.sounding) {
      if (head.audioSent) this.cut(head);
      else this.giveBack(head);
    }
    for (const turn of [...this.queue]) {
      if (turn.kind === 'answer' && !turn.sounding) this.giveBack(turn);
    }
    this.advance();
    this.refresh();
  }

  /** The callee's line has probably ended: the reply starts, but its speech does not sound until `ended`. */
  private onLikelyEnded(text: string): void {
    if (this.closed || this.failure !== undefined) return;
    // A reply that waits for its line already runs; the new estimate of the same line does not replace it.
    if (this.queue.some((turn) => turn.kind === 'answer' && !turn.go)) return;
    const heard = joinWords(this.owed, text);
    if (heard === null) return;
    this.owed = null;
    this.startAgentTurn('answer', heard, false);
    this.refresh();
  }

  private onEnded(text: string): void {
    if (this.closed || this.failure !== undefined) return;
    this.calleeSpeaking = false;
    this.silentPeriods = 0;
    const probe = this.queue.find((turn) => turn.kind === 'answer' && !turn.go);
    if (probe !== undefined) {
      probe.go = true;
    } else {
      const heard = joinWords(this.owed, text);
      this.owed = null;
      if (heard !== null) this.startAgentTurn('answer', heard, true);
    }
    this.advance();
    this.refresh();
  }

  private onDropped(): void {
    if (this.closed || this.failure !== undefined) return;
    this.calleeSpeaking = false;
    this.refresh();
  }

  /** The head is on the line and has sent audio: clear the line, stop the reply and record what was heard. One synchronous step. */
  private cut(turn: Turn): void {
    const report = this.line?.clear() ?? SILENT;
    stopTurn(turn);
    this.drop(turn);
    const heard = heardWords(turn.text, report);
    this.cutHeard = heard;
    this.record(turn, heard, true);
  }

  /** Stops a reply that has not sounded. Its callee words go back to the owed words, and the agent is told of any earlier cut again. */
  private giveBack(turn: Turn): void {
    stopTurn(turn);
    this.drop(turn);
    if (turn.previousHeard !== undefined) this.cutHeard = turn.previousHeard;
    this.owed = joinWords(this.owed, turn.heard);
  }

  private startAgentTurn(kind: 'greeting' | 'answer', heard: string | null, go: boolean): void {
    const turn = this.newTurn(kind, heard, go);
    const input: FastTurnInput = {
      heard,
      opening: kind === 'greeting',
      notes: this.newNotes(),
      ownerLines: this.ownerLines.splice(0),
    };
    if (this.cutHeard !== undefined) {
      input.previousHeard = this.cutHeard;
      turn.previousHeard = this.cutHeard;
      this.cutHeard = undefined;
    }
    const fast = this.agent.turn(input, (chunk) => this.onChunk(turn, chunk));
    turn.fast = fast;
    fast.done.then(
      (result) => this.onAgentDone(turn, result),
      (error: unknown) => this.onAgentError(turn, error),
    );
    this.advance();
  }

  private newTurn(kind: TurnKind, heard: string | null, go: boolean): Turn {
    const turn: Turn = {
      kind,
      heard,
      go,
      speech: this.mouth.speak((pcm) => this.onAudio(turn, pcm)),
      text: '',
      held: [],
      sounding: false,
      audioSent: false,
      done: false,
      stopped: false,
      markSent: false,
      startedAt: Date.now(),
    };
    turn.speech.done.then(
      () => this.onSpeechDone(turn),
      (error: unknown) => this.onSpeechError(turn, error),
    );
    this.queue.push(turn);
    return turn;
  }

  private newNotes(): string[] {
    const notes = this.deps.manager.get(this.callId).notes;
    const fresh = notes.slice(this.notesSeen);
    this.notesSeen = notes.length;
    return fresh;
  }

  private onChunk(turn: Turn, chunk: string): void {
    if (this.closed || turn.stopped || chunk === '') return;
    if (turn.firstSentAt === undefined) turn.firstSentAt = Date.now();
    turn.text += chunk;
    turn.speech.write(chunk);
  }

  private onAgentDone(turn: Turn, result: FastReply | 'cancelled'): void {
    if (this.closed || turn.stopped || result === 'cancelled') return;
    turn.result = result;
    turn.speech.end();
  }

  private onAgentError(turn: Turn, error: unknown): void {
    if (this.closed || turn.stopped) return;
    this.fail(`agent: ${reason(error)}`);
  }

  private onSpeechDone(turn: Turn): void {
    turn.done = true;
    this.markIfDone(turn);
  }

  private onSpeechError(turn: Turn, error: unknown): void {
    if (this.closed || turn.stopped) return;
    this.fail(`mouth: ${reason(error)}`);
  }

  private onAudio(turn: Turn, pcm: Int16Array): void {
    if (this.closed || turn.stopped) return;
    if (turn.sounding) this.sendAudio(turn, pcm);
    else turn.held.push(pcm);
  }

  private sendAudio(turn: Turn, pcm: Int16Array): void {
    this.line?.play(pcm);
    turn.audioSent = true;
    if (turn.kind === 'greeting') this.greetingSpoken = true;
  }

  /** The head of the queue goes on the line once it may sound and the stream is up. */
  private advance(): void {
    const head = this.queue[0];
    if (head === undefined || head.sounding || !head.go || head.stopped || this.line === undefined) return;
    this.release(head);
  }

  private release(turn: Turn): void {
    turn.sounding = true;
    for (const pcm of turn.held.splice(0)) this.sendAudio(turn, pcm);
    this.markIfDone(turn);
  }

  /** Sends the mark that Twilio returns once the utterance has played. Only for a sounding turn whose speech is finished. */
  private markIfDone(turn: Turn): void {
    const line = this.line;
    if (this.closed || line === undefined || !turn.sounding || !turn.done || turn.stopped || turn.markSent) return;
    turn.markSent = true;
    line.endUtterance(() => this.played(turn));
  }

  /** Twilio has played the turn: it is recorded, the next turn goes on the line, and a farewell ends the call. */
  private played(turn: Turn): void {
    if (this.closed || turn.stopped) return;
    this.drop(turn);
    this.record(turn, turn.text, false);
    const farewell = turn.kind === 'answer' && turn.result?.hangup === true;
    this.advance();
    if (farewell && this.queue.length === 0 && !this.calleeSpeaking) this.endCall();
    this.refresh();
  }

  private drop(turn: Turn): void {
    const index = this.queue.indexOf(turn);
    if (index !== -1) this.queue.splice(index, 1);
  }

  /** Writes the lines of a turn. The greeting carries no timing: the time spent before the callee answers is not a turn. */
  private record(turn: Turn, spoken: string, interrupted: boolean): void {
    const lines = spokenLines(turn, spoken);
    if (lines.length === 0) return;
    const timing = turn.kind === 'answer' ? timingOf(turn, interrupted) : undefined;
    this.deps.manager.recordTurn(this.callId, lines, timing);
  }

  /**
   * Runs the silence counter while the line is idle: connected, open, no callee speech and no turn in the queue. A busy call
   * stops the counter, and the next idle stretch starts a new period.
   */
  private refresh(): void {
    const busy = this.calleeSpeaking || this.queue.length > 0;
    if (!this.ready || this.closed || this.failure !== undefined || busy) {
      this.clearSilence();
      return;
    }
    if (this.silenceTimer === undefined) {
      this.silenceTimer = setTimeout(() => this.silencePeriod(), this.limits.silenceMs);
    }
  }

  private silencePeriod(): void {
    this.silenceTimer = undefined;
    this.silentPeriods += 1;
    if (this.silentPeriods >= SILENT_PERIODS_LIMIT) this.endCall();
    this.refresh();
  }

  /** Ends the call at the provider. The manager closes this session in the write that sets the final state. */
  private endCall(): void {
    void this.deps.manager.end(this.callId).catch(() => undefined);
  }

  private clearSilence(): void {
    if (this.silenceTimer !== undefined) clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
  }

  private clearMax(): void {
    if (this.maxTimer !== undefined) clearTimeout(this.maxTimer);
    this.maxTimer = undefined;
  }

  private clearTimers(): void {
    this.clearSilence();
    this.clearMax();
    if (this.handoverTimer !== undefined) clearTimeout(this.handoverTimer);
    this.handoverTimer = undefined;
  }
}

/** Stops a turn: no more text, audio or mark goes out for it. */
function stopTurn(turn: Turn): void {
  if (turn.stopped) return;
  turn.stopped = true;
  turn.fast?.cancel();
  turn.speech.cancel();
}

/** The lines of a turn: the callee words it answers, then what was spoken. */
function spokenLines(turn: Turn, spoken: string): SpokenLine[] {
  const lines: SpokenLine[] = [];
  if (turn.heard !== null) lines.push({ who: 'callee', text: turn.heard });
  if (spoken !== '') lines.push({ who: turn.kind === 'owner' ? 'owner' : 'agent', text: spoken });
  return lines;
}

function timingOf(turn: Turn, interrupted: boolean): TurnTiming {
  const timing: TurnTiming = { totalMs: turn.result?.totalMs ?? Date.now() - turn.startedAt };
  if (turn.result !== undefined) timing.firstTextMs = turn.result.firstTextMs;
  if (turn.firstSentAt !== undefined) timing.firstSentMs = turn.firstSentAt - turn.startedAt;
  if (interrupted) timing.interrupted = true;
  return timing;
}

/** The part of the text that was heard, from the audio heard and the audio sent. Cut down to the last whole word. */
function heardWords(text: string, report: Report): string {
  if (report.sentMs <= 0) return '';
  return wordsWithin(text, Math.min(1, report.heardMs / report.sentMs));
}

function wordsWithin(text: string, fraction: number): string {
  if (fraction >= 1) return text.trim();
  const head = text.slice(0, Math.floor(text.length * fraction));
  if (/\s/.test(text.charAt(head.length))) return head.trim();
  const lastSpace = head.search(/\s\S*$/);
  return lastSpace === -1 ? '' : head.slice(0, lastSpace).trim();
}

/** Joins two pieces of callee words. An empty side leaves the other one as it is; both empty gives null. */
function joinWords(first: string | null, second: string | null): string | null {
  const parts = [first, second].filter((part): part is string => part !== null && part !== '');
  return parts.length === 0 ? null : parts.join(' ');
}

/** Admits the upgrade of a stream path with a known secret. A wrong secret is refused; a second connection is refused. */
export function createStreamCalls(deps: StreamDeps): StreamCalls {
  const sessions = new Map<string, StreamSession>();
  const limits: Limits = {
    silenceMs: deps.silenceMs ?? DEFAULT_SILENCE_MS,
    handoverMs: deps.handoverMs ?? DEFAULT_HANDOVER_MS,
    maxCallMs: deps.maxCallMs ?? DEFAULT_MAX_CALL_MS,
  };
  return {
    async open(record: CallRecord): Promise<LiveCall> {
      if (record.policy === 'none') throw new Error('a stream call needs an agent: its policy is none');
      const [agent, mouth] = await Promise.allSettled([
        deps.startAgent({ task: record.task, policy: record.policy, model: deps.model }),
        deps.openMouth(),
      ]);
      if (agent.status === 'rejected' || mouth.status === 'rejected') {
        if (agent.status === 'fulfilled') agent.value.close();
        if (mouth.status === 'fulfilled') mouth.value.close();
        throw agent.status === 'rejected' ? agent.reason : mouth.reason;
      }
      const session = new StreamSession(
        deps,
        limits,
        record.callId,
        agent.value,
        mouth.value,
        () => sessions.delete(record.streamSecret),
      );
      sessions.set(record.streamSecret, session);
      session.greet();
      return session;
    },
    upgrade(pathname, request, socket, head) {
      const secret = pathname.startsWith(STREAM_PATH_PREFIX) ? pathname.slice(STREAM_PATH_PREFIX.length) : '';
      const session = sessions.get(secret);
      if (session === undefined) return refuse(socket, 404, 'Not Found');
      if (!session.admits()) return refuse(socket, 409, 'Conflict');
      const connection = acceptWebSocket(request, socket, head);
      if (connection !== undefined) session.attach(connection);
    },
  };
}

function refuse(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
}

function parseMessage(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
