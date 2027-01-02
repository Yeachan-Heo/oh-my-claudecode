import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallRecord, CallState, LiveCall, LiveCallWriter, LiveRest, SpokenLine, TurnTiming } from '../core.js';
import type { FastAgent, FastReply, FastTurn, FastTurnInput } from '../fast-agent.js';
import type { Ears, EarsEvents, Mouth, Utterance } from '../stream-ports.js';
import { createStreamCalls, type StreamCalls } from '../stream-session.js';
import { STREAM_PATH_PREFIX } from '../twilio.js';
import { connectWebSocket, type WsConnection } from '../ws.js';

// Local stand-ins: the agent, the mouth and the ears are fakes that the test drives step by step; the Twilio side is a real
// WebSocket client on a local server. The fakes follow the real services where the session depends on them: the ears give the
// whole callee line since its start, and the mouth may hold text it has not voiced yet. The writer keeps the record in memory and
// closes the live call on a final state, as the manager does. Secrets and call ids are invented.
const SECRET = 'stream-test-secret-0123456789abcdef';
const CALL_ID = 'call-stream-test-1';
const CALL_SID = 'CA-stream-test-1';
const STREAM_SID = 'MZ-stream-test-1';
const TO = 'callee-test';

type Message = Record<string, unknown>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await sleep(10);
  if (!check()) throw new Error('condition not reached');
}

/** The start message of Twilio's media stream, in the shape Twilio sends. */
function startEvent(callSid: string): Message {
  return {
    event: 'start',
    sequenceNumber: '1',
    streamSid: STREAM_SID,
    start: {
      accountSid: 'AC-stream-test',
      streamSid: STREAM_SID,
      callSid,
      tracks: ['inbound'],
      mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
      customParameters: {},
    },
  };
}

/** A caller's audio message of Twilio's media stream: base64 mu-law in media.payload, on the inbound track. */
function inboundMedia(payload: string): Message {
  return {
    event: 'media',
    sequenceNumber: '2',
    streamSid: STREAM_SID,
    media: { track: 'inbound', chunk: '1', timestamp: '0', payload },
  };
}

/** Records the calls of the session on one record. A final state closes the live call, as the manager's write does. */
class FakeWriter implements LiveCallWriter {
  record: CallRecord;
  live: LiveCall | undefined = undefined;
  readonly transcript: SpokenLine[] = [];
  readonly timings: TurnTiming[] = [];
  readonly states: Array<{ state: CallState; failure?: string }> = [];
  readonly ended: string[] = [];

  constructor(record: CallRecord) {
    this.record = record;
  }

  get(): CallRecord {
    return this.record;
  }

  list(): CallRecord[] {
    return [this.record];
  }

  setState(callId: string, state: CallState, options: { providerCallId?: string; failure?: string; hungUp?: boolean } = {}): CallRecord {
    if (this.record.state === 'completed' || this.record.state === 'failed') return this.record;
    this.states.push({ state, failure: options.failure });
    this.record = {
      ...this.record,
      state,
      failure: state === 'failed' ? options.failure : undefined,
      hungUp: options.hungUp ?? this.record.hungUp,
    };
    if (state === 'completed' || state === 'failed') {
      const rest: LiveRest | undefined = this.live?.close();
      if (rest !== undefined) {
        this.transcript.push(...rest.lines);
        if (rest.unanswered !== null) this.transcript.push({ who: 'callee', text: rest.unanswered });
      }
    }
    return this.record;
  }

  async end(callId: string): Promise<CallRecord> {
    this.ended.push(callId);
    return this.setState(callId, 'completed', { hungUp: true });
  }

  recordTurn(callId: string, lines: readonly SpokenLine[], timing?: TurnTiming): void {
    this.transcript.push(...lines.map((line) => ({ ...line })));
    if (timing !== undefined) this.timings.push(timing);
  }

  trimLastLine(): void {
    return;
  }
}

/**
 * One utterance of the fake mouth. Each write is one second of audio, but the audio is sent only when `release` is called or the
 * speech ends, so a test can hold the mouth back while the text is already written: the mouth may have text it has not voiced.
 */
class FakeSpeech implements Utterance {
  text = '';
  cancelled = false;
  finished = false;
  private unvoiced = 0;
  private resolve: (value: 'finished' | 'cancelled') => void = () => undefined;
  private reject: (error: Error) => void = () => undefined;
  readonly done = new Promise<'finished' | 'cancelled'>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });

  constructor(private readonly onAudio: (pcm: Int16Array) => void) {}

  write(text: string): void {
    if (this.cancelled || this.finished) return;
    this.text += text;
    this.unvoiced += 1;
  }

  /** Sends the audio of the next `count` writes, or of all unvoiced text when no count is given. */
  release(count = this.unvoiced): void {
    if (this.cancelled) return;
    const sent = Math.min(count, this.unvoiced);
    for (let i = 0; i < sent; i += 1) {
      this.unvoiced -= 1;
      this.onAudio(new Int16Array(8000));
    }
  }

  end(): void {
    if (this.cancelled) return;
    this.release();
    this.finished = true;
    this.resolve('finished');
  }

  /** No audio after this, as the real mouth promises. */
  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.resolve('cancelled');
  }

  fail(reason: string): void {
    this.reject(new Error(reason));
  }
}

class FakeMouth implements Mouth {
  readonly speeches: FakeSpeech[] = [];
  closed = false;

  speak(onAudio: (pcm: Int16Array) => void): Utterance {
    const speech = new FakeSpeech(onAudio);
    this.speeches.push(speech);
    return speech;
  }

  close(): void {
    this.closed = true;
  }
}

/** One turn of the fake agent. The test decides what it says and when it finishes. It says nothing after it is cancelled. */
class FakeTurn implements FastTurn {
  cancelled = false;
  /** Set by the first text of the turn, as claude writes it. */
  private begun = false;
  private resolve: (value: FastReply | 'cancelled') => void = () => undefined;
  readonly done = new Promise<FastReply | 'cancelled'>((resolve) => {
    this.resolve = resolve;
  });

  constructor(
    readonly input: FastTurnInput,
    private readonly onText: (chunk: string) => void,
  ) {}

  get textStarted(): boolean {
    return this.begun;
  }

  say(chunk: string): void {
    this.begun = true;
    if (!this.cancelled) this.onText(chunk);
  }

  finish(hangup = false): void {
    this.resolve({
      spoken: '',
      truncated: false,
      firstTextMs: 1,
      totalMs: 2,
      ...(hangup ? { hangup: true } : {}),
    });
  }

  cancel(): void {
    this.cancelled = true;
    this.resolve('cancelled');
  }
}

class FakeAgent implements FastAgent {
  readonly turns: FakeTurn[] = [];
  closed = false;
  private readonly exits: Array<(why: string) => void> = [];

  turn(input: FastTurnInput, onText: (chunk: string) => void): FastTurn {
    const turn = new FakeTurn(input, onText);
    this.turns.push(turn);
    return turn;
  }

  onExit(listener: (why: string) => void): void {
    this.exits.push(listener);
  }

  close(): void {
    this.closed = true;
  }

  exit(why: string): void {
    for (const listener of this.exits) listener(why);
  }
}

class FakeEars implements Ears {
  readonly heard: Uint8Array[] = [];
  closed = false;

  hear(mulaw: Uint8Array): void {
    this.heard.push(mulaw);
  }

  close(): void {
    this.closed = true;
  }
}

/** The Twilio side of the connection: what it received, and the marks it plays back. */
class TwilioSide {
  readonly messages: Message[] = [];
  private readonly echoed = new Set<string>();

  constructor(readonly socket: WsConnection) {
    socket.on('message', (text: string) => this.messages.push(JSON.parse(text) as Message));
  }

  get open(): boolean {
    return this.socket.isOpen;
  }

  send(message: Message): void {
    this.socket.send(JSON.stringify(message));
  }

  start(): void {
    this.send(startEvent(CALL_SID));
  }

  count(event: string): number {
    return this.messages.filter((message) => message.event === event).length;
  }

  /** Plays everything sent so far: each mark comes back once the audio before it has played. */
  playAll(): void {
    for (const message of this.messages) {
      if (message.event !== 'mark') continue;
      const name = String((message.mark as { name: unknown }).name);
      if (this.echoed.has(name)) continue;
      this.echoed.add(name);
      this.send({ event: 'mark', streamSid: STREAM_SID, mark: { name } });
    }
  }
}

interface RigOptions {
  policy?: 'safe-read-only' | 'none';
  silenceMs?: number;
  handoverMs?: number;
  maxCallMs?: number;
  earsGate?: Promise<void>;
}

class Rig {
  readonly writer: FakeWriter;
  readonly agents: FakeAgent[] = [];
  readonly mouth = new FakeMouth();
  readonly ears = new FakeEars();
  live: LiveCall | undefined = undefined;
  port = 0;
  private earsEvents: EarsEvents | undefined = undefined;
  private readonly sockets: WsConnection[] = [];
  private readonly streams: StreamCalls;
  private readonly server: Server;
  private readonly record: CallRecord;

  constructor(options: RigOptions = {}) {
    this.record = {
      callId: CALL_ID,
      provider: 'mock',
      to: TO,
      task: 'Zarezerwuj bilet.',
      policy: options.policy ?? 'safe-read-only',
      mode: 'stream',
      state: 'initiated',
      providerCallId: CALL_SID,
      streamSecret: SECRET,
      createdAt: '2026-12-27T12:00:00.000Z',
      updatedAt: '2026-12-27T12:00:00.000Z',
      notes: [],
      transcript: [],
    };
    this.writer = new FakeWriter(this.record);
    const gate = options.earsGate ?? Promise.resolve();
    this.streams = createStreamCalls({
      manager: this.writer,
      model: 'test-model',
      language: 'pl-PL',
      startAgent: async () => {
        const agent = new FakeAgent();
        this.agents.push(agent);
        return agent;
      },
      openMouth: async () => this.mouth,
      openEars: async (_language, events) => {
        this.earsEvents = events;
        await gate;
        return this.ears;
      },
      silenceMs: options.silenceMs ?? 60_000,
      handoverMs: options.handoverMs ?? 60_000,
      maxCallMs: options.maxCallMs ?? 600_000,
    });
    this.server = createServer();
    this.server.on('upgrade', (request, socket, head) => {
      this.streams.upgrade(new URL(request.url ?? '/', 'http://127.0.0.1').pathname, request, socket, head);
    });
  }

  get agent(): FakeAgent {
    const agent = this.agents[0];
    if (agent === undefined) throw new Error('no agent was started');
    return agent;
  }

  get events(): EarsEvents {
    if (this.earsEvents === undefined) throw new Error('the ears are not open');
    return this.earsEvents;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async open(): Promise<LiveCall> {
    const live = await this.streams.open(this.record);
    this.live = live;
    this.writer.live = live;
    return live;
  }

  async connect(secret = SECRET): Promise<TwilioSide> {
    const socket = await connectWebSocket(`ws://127.0.0.1:${this.port}${STREAM_PATH_PREFIX}${secret}`);
    this.sockets.push(socket);
    return new TwilioSide(socket);
  }

  close(): void {
    this.live?.close();
    for (const socket of this.sockets) socket.close();
    this.server.close();
  }
}

const rigs: Rig[] = [];

async function startRig(options: RigOptions = {}): Promise<Rig> {
  const rig = new Rig(options);
  rigs.push(rig);
  await rig.listen();
  return rig;
}

/** Opens the call, speaks the greeting, connects Twilio, starts the stream, and plays the greeting out. */
async function beginCall(rig: Rig): Promise<TwilioSide> {
  await rig.open();
  rig.agent.turns[0]?.say('Dzień dobry.');
  rig.agent.turns[0]?.finish();
  const twilio = await rig.connect();
  twilio.start();
  await waitUntil(() => (twilio.playAll(), rig.writer.transcript.length > 0));
  return twilio;
}

function texts(rig: Rig): string[] {
  return rig.writer.transcript.map((line) => line.text);
}

afterEach(() => {
  for (const rig of rigs.splice(0)) rig.close();
  vi.useRealTimers();
});

describe('stream session', () => {
  it('runs a whole call from greeting to hang-up', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    expect(texts(rig)).toEqual(['Dzień dobry.']);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => (twilio.playAll(), rig.writer.transcript.length === 3));

    rig.events.started();
    rig.events.ended('Dziękuję, do widzenia.');
    rig.agent.turns[2]?.say('Do widzenia.');
    rig.agent.turns[2]?.finish(true);
    await waitUntil(() => (twilio.playAll(), rig.writer.ended.length === 1));

    expect(rig.writer.record.state).toBe('completed');
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Ile kosztuje bilet?', 'Dwieście złotych.', 'Dziękuję, do widzenia.', 'Do widzenia.']);
    await waitUntil(() => !twilio.open);
  });

  it('keeps a reply silent until the callee line has ended, then sounds it at once', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    const media = twilio.count('media');

    rig.events.likelyEnded('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych.');
    rig.agent.turns[1]?.finish();
    await sleep(60);
    expect(twilio.count('media')).toBe(media);

    rig.events.ended('Ile kosztuje bilet?');
    await waitUntil(() => twilio.count('media') > media);
  });

  it('a reply kept for a line that ends with other punctuation and case is not asked again', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    const media = twilio.count('media');

    rig.events.likelyEnded('dobrze, jutro');
    rig.agent.turns[1]?.say('Do zobaczenia.');
    rig.agent.turns[1]?.finish();
    await sleep(60);
    expect(twilio.count('media')).toBe(media);

    rig.events.ended('Dobrze. Jutro.');
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Do zobaczenia.')));

    expect(rig.agent.turns).toHaveLength(2);
    expect(rig.agent.turns[1]?.cancelled).toBe(false);
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Dobrze. Jutro.', 'Do zobaczenia.']);
  });

  it('a reply is dropped when a decimal comma changes the number, though the words are the same', async () => {
    const rig = await startRig();
    await beginCall(rig);

    rig.events.likelyEnded('to będzie 1,5');
    rig.agent.turns[1]?.say('Tak.');
    rig.agent.turns[1]?.finish();
    rig.events.ended('to będzie 15');

    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    expect(rig.agent.turns).toHaveLength(3);
    expect(rig.agent.turns[2]?.input.heard).toBe('to będzie 15');
  });

  it('a reply is dropped when a percent sign is added to a number, in either order', async () => {
    const rig = await startRig();
    await beginCall(rig);

    rig.events.likelyEnded('10%');
    rig.agent.turns[1]?.say('Tak.');
    rig.agent.turns[1]?.finish();
    rig.events.ended('10');

    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    expect(rig.agent.turns).toHaveLength(3);
    expect(rig.agent.turns[2]?.input.heard).toBe('10');

    const other = await startRig();
    await beginCall(other);

    other.events.likelyEnded('10');
    other.agent.turns[1]?.say('Tak.');
    other.agent.turns[1]?.finish();
    other.events.ended('10%');

    expect(other.agent.turns[1]?.cancelled).toBe(true);
    expect(other.agent.turns).toHaveLength(3);
    expect(other.agent.turns[2]?.input.heard).toBe('10%');
  });

  it('a reply is dropped when the line ends with another word, though the punctuation is the same', async () => {
    const rig = await startRig();
    await beginCall(rig);

    rig.events.likelyEnded('dobrze, jutro');
    rig.agent.turns[1]?.say('Do zobaczenia.');
    rig.agent.turns[1]?.finish();
    rig.events.ended('Dobrze, wieczorem.');

    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    expect(rig.agent.turns).toHaveLength(3);
    expect(rig.agent.turns[2]?.input.heard).toBe('Dobrze, wieczorem.');
  });

  it('a probe for a line with no words is kept when the line ends with no words', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);

    rig.events.ended('Ile kosztuje bilet?');
    rig.events.started();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);

    rig.events.likelyEnded('');
    rig.events.ended('');
    expect(rig.agent.turns).toHaveLength(3);
    expect(rig.agent.turns[2]?.cancelled).toBe(false);
    expect(rig.agent.turns[2]?.input.heard).toBe('Ile kosztuje bilet?');

    rig.agent.turns[2]?.say('Dwieście złotych.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Dwieście złotych.')));
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Ile kosztuje bilet?', 'Dwieście złotych.']);
  });

  it('resumed drops the reply and joins the callee words of the whole line', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);

    rig.events.likelyEnded('Ile kosztuje');
    rig.agent.turns[1]?.say('Dwieście');
    rig.events.resumed();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);

    rig.events.ended('Ile kosztuje bilet');
    expect(rig.agent.turns[2]?.input.heard).toBe('Ile kosztuje bilet');
    rig.agent.turns[2]?.say('Dwieście złotych.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Dwieście złotych.')));

    expect(texts(rig)).toEqual(['Dzień dobry.', 'Ile kosztuje bilet', 'Dwieście złotych.']);
  });

  it('a reply claude has not begun gives its words, notes and owner line back to the next turn once', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    rig.writer.get().notes.push('Zadzwoń po południu.');

    rig.live?.say('Chwila.');
    rig.events.ended('Ile kosztuje bilet?');
    expect(rig.agent.turns[1]?.input.notes).toEqual(['Zadzwoń po południu.']);
    expect(rig.agent.turns[1]?.input.ownerLines).toEqual(['Chwila.']);

    rig.events.started();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    rig.events.ended('Nie.');
    const next = rig.agent.turns[2]?.input;
    expect(next?.heard).toBe('Ile kosztuje bilet? Nie.');
    expect(next?.notes).toEqual(['Zadzwoń po południu.']);
    expect(next?.ownerLines).toEqual(['Chwila.']);
    expect(next?.previousHeard).toBeUndefined();

    rig.agent.turns[2]?.say('Dwieście.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Dwieście.')));
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Chwila.', 'Ile kosztuje bilet? Nie.', 'Dwieście.']);
  });

  it('a reply claude has begun keeps its words and notes, records the callee words once, and the next turn is told it was not heard', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    rig.writer.get().notes.push('Zadzwoń po południu.');

    rig.events.ended('Ile kosztuje bilet?');
    expect(rig.agent.turns[1]?.input.notes).toEqual(['Zadzwoń po południu.']);
    rig.agent.turns[1]?.say('Dwieście');
    rig.events.started();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);

    rig.events.ended('Nie.');
    const next = rig.agent.turns[2]?.input;
    expect(next?.heard).toBe('Nie.');
    expect(next?.notes).toEqual([]);
    expect(next?.previousHeard).toBe('');

    rig.agent.turns[2]?.say('Rozumiem.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Rozumiem.')));
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Ile kosztuje bilet?', 'Nie.', 'Rozumiem.']);
  });

  it('a given-back reply that claude has not begun passes on the earlier cut again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);
    const marks = twilio.count('mark');

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => twilio.count('mark') === marks + 1);
    vi.setSystemTime(1_001_500);
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);

    rig.events.ended('Nie.');
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('Dwieście');
    rig.events.started();
    expect(rig.agent.turns[2]?.cancelled).toBe(true);

    rig.events.ended('Nie, dziękuję.');
    expect(rig.agent.turns[3]?.input.previousHeard).toBe('Dwieście');
  });

  it('a given-back reply that claude has begun tells the next turn the callee heard none of it, not the earlier cut', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);
    const marks = twilio.count('mark');

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => twilio.count('mark') === marks + 1);
    vi.setSystemTime(1_001_500);
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);

    rig.events.ended('Nie.');
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('Dwieście');
    rig.agent.turns[2]?.say('Rozumiem.');
    rig.events.started();
    expect(rig.agent.turns[2]?.cancelled).toBe(true);

    rig.events.ended('Nie, dziękuję.');
    expect(rig.agent.turns[3]?.input.previousHeard).toBe('');
  });

  it('a queued reply given back after a cut of the line before it keeps the part the callee heard', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);
    const marks = twilio.count('mark');

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => twilio.count('mark') === marks + 1);
    // The callee's next line ends while the first reply still plays: its reply waits behind the one on the line.
    rig.events.ended('Nie.');
    rig.agent.turns[2]?.say('Rozumiem.');
    vi.setSystemTime(1_001_500);
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);
    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    expect(rig.agent.turns[2]?.cancelled).toBe(true);

    rig.events.ended('Nie, dziękuję.');
    expect(rig.agent.turns[3]?.input.previousHeard).toBe('Dwieście');
  });

  it('a reply cut before its first word is answered once as the unheard question, and the turn is told nothing was heard', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.mouth.speeches[1]?.release(1);
    // The callee speaks at once: none of the reply has played.
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);
    expect(rig.agent.turns[1]?.cancelled).toBe(true);

    // The callee's line ends with no words: the question is asked again, and the turn is told nothing was heard.
    rig.events.ended('');
    expect(rig.agent.turns).toHaveLength(3);
    expect(rig.agent.turns[2]?.input.heard).toBeNull();
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('');
  });

  it('interrupted twice in a row: the next turn is told what the callee heard of the last reply cut', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);
    const marks = twilio.count('mark');

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => twilio.count('mark') === marks + 1);
    vi.setSystemTime(1_001_500);
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);

    rig.events.ended('Nie.');
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('Dwieście');
    rig.agent.turns[2]?.say('Rozumiem.');
    rig.mouth.speeches[2]?.release(1);
    // The second reply's audio starts now, and the callee speaks before any of it has played.
    rig.events.started();
    expect(rig.agent.turns[2]?.cancelled).toBe(true);
    await waitUntil(() => twilio.count('clear') === 2);

    rig.events.ended('Nie, dziękuję.');
    expect(rig.agent.turns[3]?.input.previousHeard).toBe('');
    expect(rig.agent.turns[3]?.input.heard).toBe('Nie, dziękuję.');
  });

  it('a reply cut after its last word passes the whole reply as heard', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);
    const marks = twilio.count('mark');

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => twilio.count('mark') === marks + 1);
    // The whole second of the reply has been heard when the callee speaks again.
    vi.setSystemTime(1_002_000);
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);

    rig.events.ended('Nie.');
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('Dwieście złotych, a ulgowy.');
  });

  it('a reply that plays in full gives the next turn no heard line', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Dwieście złotych, a ulgowy.')));

    rig.events.ended('Nie.');
    expect(rig.agent.turns[2]?.input.previousHeard).toBeUndefined();
  });

  it('a reply claude began and that was cut by a cough: the question is answered once, with no words repeated', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście');
    rig.events.started();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    rig.events.dropped();

    expect(rig.agent.turns).toHaveLength(3);
    expect(rig.agent.turns[2]?.input.heard).toBeNull();
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('');

    rig.agent.turns[2]?.say('Dwieście złotych.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Dwieście złotych.')));
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Ile kosztuje bilet?', 'Dwieście złotych.']);
  });

  it('a cut reply that the callee ended with no words is answered once, as the unheard question', async () => {
    const rig = await startRig();
    await beginCall(rig);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście');
    rig.events.started();
    rig.events.ended('');

    expect(rig.agent.turns).toHaveLength(3);
    expect(rig.agent.turns[2]?.input.heard).toBeNull();
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('');
  });

  it('the callee speaking again replaces the unheard question with a regular turn', async () => {
    const rig = await startRig();
    await beginCall(rig);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście');
    rig.events.started();
    rig.events.dropped();
    expect(rig.agent.turns[2]?.input.heard).toBeNull();

    rig.events.started();
    expect(rig.agent.turns[2]?.cancelled).toBe(true);
    rig.events.ended('Nie.');

    expect(rig.agent.turns).toHaveLength(4);
    expect(rig.agent.turns[3]?.input.heard).toBe('Nie.');
    expect(rig.agent.turns[3]?.input.previousHeard).toBe('');
  });

  it('keeps the callee words in conversation order when they are given back before a line that still plays', async () => {
    const rig = await startRig();
    await rig.open();
    rig.agent.turns[0]?.say('Dzień dobry.');
    rig.agent.turns[0]?.finish();
    // The greeting is on the line and not yet played, so it is still in the queue when the reply is given back.
    const twilio = await rig.connect();
    twilio.start();
    await waitUntil(() => twilio.count('media') > 0);

    rig.events.ended('Halo?');
    rig.agent.turns[1]?.say('Odpowiedź.');
    rig.events.started();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);

    await waitUntil(() => (twilio.playAll(), texts(rig).length >= 2));
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Halo?']);
  });

  it('does not repeat the words of a line that resumed', async () => {
    const rig = await startRig();
    await beginCall(rig);

    rig.events.started();
    rig.events.likelyEnded('Test');
    rig.events.resumed();
    rig.events.likelyEnded('Test słyszecie');
    rig.events.ended('Test słyszecie. Kto mówi?');

    expect(rig.agent.turns).toHaveLength(4);
    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    expect(rig.agent.turns[2]?.cancelled).toBe(true);
    expect(rig.agent.turns[3]?.input.heard).toBe('Test słyszecie. Kto mówi?');
  });

  it('cuts a reply that plays: clears the line, records the heard part and passes previousHeard', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);
    const marks = twilio.count('mark');

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.agent.turns[1]?.finish();
    // The mouth has ended the speech, so its audio is all sent and its mark goes out once it has played.
    await waitUntil(() => twilio.count('mark') === marks + 1);
    // Half of the one second of audio was heard when the callee speaks again.
    vi.setSystemTime(1_001_500);
    rig.events.started();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    await waitUntil(() => twilio.count('clear') === 1);

    rig.events.ended('Nie.');
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('Dwieście');
    rig.agent.turns[2]?.say('Rozumiem.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Rozumiem.')));
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Ile kosztuje bilet?', 'Dwieście', 'Nie.', 'Rozumiem.']);
  });

  it('records only the part the mouth has voiced while it still speaks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    // One second of audio is sent; the mouth has not ended, so the rest of its text is not voiced yet.
    rig.mouth.speeches[1]?.release(1);
    vi.setSystemTime(1_001_500);
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);

    // Half a second heard is about six characters: no whole word, so nothing of the reply was heard.
    rig.events.ended('Nie.');
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('');
    expect(texts(rig)).not.toContain('Dwieście');
  });

  it('lets callee words over the greeting and an owner line pass, and answers them after', async () => {
    const rig = await startRig();
    await rig.open();
    rig.agent.turns[0]?.say('Dzień dobry.');
    rig.agent.turns[0]?.finish();
    const twilio = await rig.connect();
    twilio.start();
    await waitUntil(() => twilio.count('media') > 0);

    // The greeting is on the line and not yet played back: nothing cuts it.
    rig.live?.say('Proszę o miejsce.');
    rig.events.started();
    rig.events.ended('Ile?');
    rig.agent.turns[1]?.say('Tak.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => (twilio.playAll(), rig.writer.transcript.length === 4));
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Proszę o miejsce.', 'Ile?', 'Tak.']);
    expect(twilio.count('clear')).toBe(0);
  });

  it('answers the owed words when a cough starts and drops', async () => {
    const rig = await startRig();
    await rig.open();
    rig.agent.turns[0]?.say('Dzień dobry.');
    rig.agent.turns[0]?.finish();
    const twilio = await rig.connect();
    twilio.start();
    // The greeting sounds and is not yet played, so the reply below waits behind it.
    await waitUntil(() => twilio.count('media') > 0);

    rig.events.ended('Ile kosztuje bilet?');
    rig.events.started();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    rig.events.dropped();
    expect(rig.agent.turns[2]?.input.heard).toBe('Ile kosztuje bilet?');

    rig.agent.turns[2]?.say('Dwieście złotych.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Dwieście złotych.')));
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Ile kosztuje bilet?', 'Dwieście złotych.']);
  });

  it('an owner line does not give back a reply that waits for its line', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);

    rig.live?.say('Proszę o bilet.');
    rig.events.ended('Ile kosztuje bilet?');
    rig.live?.say('Chwila.');
    expect(rig.agent.turns[1]?.cancelled).toBe(false);

    rig.agent.turns[1]?.say('Dwieście złotych.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Dwieście złotych.')));
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Proszę o bilet.', 'Chwila.', 'Ile kosztuje bilet?', 'Dwieście złotych.']);
  });

  it('an owner line keeps a probe alive, and the callee line is answered once when it ends', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    const media = twilio.count('media');

    rig.events.likelyEnded('Ile kosztuje bilet?');
    rig.live?.say('Chwila.');
    // The owner line sounds at once: it does not wait for the callee line to end.
    await waitUntil(() => twilio.count('media') > media);
    expect(rig.agent.turns[1]?.cancelled).toBe(false);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Dwieście złotych.')));
    expect(rig.agent.turns).toHaveLength(2);
    expect(rig.agent.turns[1]?.input.heard).toBe('Ile kosztuje bilet?');
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Chwila.', 'Ile kosztuje bilet?', 'Dwieście złotych.']);
  });

  it('an owner line answers the owed words of a line that ended without a reply', async () => {
    const rig = await startRig();
    await rig.open();
    rig.agent.turns[0]?.say('Dzień dobry.');
    rig.agent.turns[0]?.finish();
    const twilio = await rig.connect();
    twilio.start();
    await waitUntil(() => twilio.count('media') > 0);

    rig.events.ended('Ile kosztuje bilet?');
    rig.events.started();
    rig.live?.say('Chwila.');
    expect(rig.agent.turns[2]?.input.heard).toBe('Ile kosztuje bilet?');
  });

  it('passes the callee audio to the ears while the agent speaks', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    const media = twilio.count('media');

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych');
    rig.mouth.speeches[1]?.release();
    await waitUntil(() => twilio.count('media') > media);
    expect(rig.mouth.speeches[1]?.finished).toBe(false);

    const payload = Buffer.from([9, 10, 11]).toString('base64');
    twilio.send(inboundMedia(payload));
    await waitUntil(() => rig.ears.heard.length === 1);
    expect(Buffer.from(rig.ears.heard[0]).toString('base64')).toBe(payload);
    expect(rig.mouth.speeches[1]?.finished).toBe(false);
  });

  it('keeps audio that arrives before the ears are open', async () => {
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const rig = await startRig({ earsGate: gate });
    const twilio = await beginCall(rig);

    const first = Buffer.from([1, 2, 3]).toString('base64');
    const second = Buffer.from([4, 5, 6]).toString('base64');
    twilio.send(inboundMedia(first));
    twilio.send(inboundMedia(second));
    await sleep(50);
    expect(rig.ears.heard).toHaveLength(0);

    openGate();
    twilio.send(inboundMedia(first));
    await waitUntil(() => rig.ears.heard.length === 3);
    expect(rig.ears.heard.map((chunk) => Buffer.from(chunk).toString('base64'))).toEqual([first, second, first]);
  });

  it('plays the farewell before the call ends', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    const marks = twilio.count('mark');

    rig.events.ended('Dziękuję.');
    rig.agent.turns[1]?.say('Do widzenia.');
    rig.agent.turns[1]?.finish(true);
    await waitUntil(() => twilio.count('mark') === marks + 1);
    // The farewell has sounded, but Twilio has not played it back yet: the call is still open.
    expect(rig.writer.ended).toEqual([]);

    await waitUntil(() => (twilio.playAll(), rig.writer.ended.length === 1));
    expect(texts(rig)).toContain('Do widzenia.');
  });

  it('does not hang up when the callee speaks over the farewell', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    const marks = twilio.count('mark');

    rig.events.ended('Dziękuję.');
    rig.agent.turns[1]?.say('Do widzenia.');
    rig.agent.turns[1]?.finish(true);
    await waitUntil(() => twilio.count('mark') === marks + 1);
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);
    expect(rig.writer.record.state).toBe('answered');

    rig.events.ended('Chwila.');
    rig.agent.turns[2]?.say('Tak.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Tak.')));
    expect(rig.writer.ended).toEqual([]);
  });

  it('does not run the silence counter during a long callee line, and ends the call after three silent periods', async () => {
    const rig = await startRig({ silenceMs: 150 });
    const twilio = await beginCall(rig);
    rig.events.started();
    await sleep(500);
    expect(rig.writer.ended).toEqual([]);
    expect(rig.writer.record.state).toBe('answered');

    rig.events.ended('Długa, długa wypowiedź.');
    rig.agent.turns[1]?.say('Dobrze.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => (twilio.playAll(), rig.writer.ended.length === 1));
    expect(texts(rig)).toContain('Dobrze.');
  });

  it('ends the call at the time limit', async () => {
    const rig = await startRig({ maxCallMs: 80 });
    await rig.open();
    const twilio = await rig.connect();
    twilio.start();
    await waitUntil(() => rig.writer.record.state === 'answered');
    await waitUntil(() => rig.writer.ended.length === 1);
    expect(rig.writer.record.state).toBe('completed');
  });

  it.each([
    ['the agent', (rig: Rig) => rig.agent.exit('claude exited with code 1'), 'agent: claude exited with code 1'],
    [
      'the mouth',
      (rig: Rig) => {
        rig.events.ended('Ile?');
        rig.mouth.speeches[1]?.fail('Fish closed the socket');
      },
      'mouth: Fish closed the socket',
    ],
    ['the ears', (rig: Rig) => rig.events.failed('Deepgram closed'), 'ears: Deepgram closed'],
  ])('fails the call with a reason and closes the stream when %s fails', async (_name, breakIt, expected) => {
    const rig = await startRig({ handoverMs: 40 });
    const twilio = await beginCall(rig);
    breakIt(rig);
    await waitUntil(() => !twilio.open);
    expect(rig.live?.failed).toBe(expected);
    await waitUntil(() => rig.writer.record.state === 'failed');
    expect(rig.writer.record.failure).toBe(`stream: ${expected}`);
  });

  it('fails the call at once when the record refuses a played turn, instead of going silent', async () => {
    const rig = await startRig({ handoverMs: 40 });
    const twilio = await beginCall(rig);
    rig.writer.recordTurn = () => {
      throw new Error('record refused');
    };

    rig.events.ended('Ile?');
    rig.agent.turns[1]?.say('Tak.');
    rig.agent.turns[1]?.finish();
    await waitUntil(() => (twilio.playAll(), rig.live?.failed !== undefined));
    expect(rig.live?.failed).toBe('record refused');
    await waitUntil(() => !twilio.open);
  });

  it('leaves the record as it is when the agent fails before the stream connects', async () => {
    const rig = await startRig({ handoverMs: 40 });
    await rig.open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    rig.agent.exit('claude exited with code 1');
    await vi.advanceTimersByTimeAsync(200);
    expect(rig.live?.failed).toBe('agent: claude exited with code 1');
    expect(rig.writer.states).toEqual([]);
    expect(rig.writer.ended).toEqual([]);
    expect(rig.writer.record.state).toBe('initiated');
  });

  it('refuses a wrong secret, a wrong call sid and a second connection', async () => {
    const rig = await startRig();
    await rig.open();
    await expect(rig.connect('wrong-secret')).rejects.toThrow('HTTP 404');

    const first = await rig.connect();
    await expect(rig.connect()).rejects.toThrow('HTTP 409');
    first.send(startEvent('CA-wrong'));
    await waitUntil(() => !first.open);
    expect(rig.live?.failed).toBe('twilio: the call sid does not match the call');
  });

  it('refuses to open a call whose policy is none', async () => {
    const rig = await startRig({ policy: 'none' });
    await expect(rig.open()).rejects.toThrow('policy is none');
    expect(rig.agents).toHaveLength(0);
  });

  it('close returns what was not recorded, the owed words, and whether the greeting was spoken', async () => {
    const rig = await startRig();
    await rig.open();
    const rest = rig.live?.close();
    expect(rest).toEqual({ lines: [], unanswered: null, opening: true });
    expect(rig.live?.close()).toEqual({ lines: [], unanswered: null, opening: false });

    const other = await startRig();
    const twilio = await beginCall(other);
    other.events.likelyEnded('Ile kosztuje bilet');
    other.agent.turns[1]?.say('Dwieście');
    expect(other.live?.close()).toEqual({ lines: [], unanswered: 'Ile kosztuje bilet', opening: false });
    await waitUntil(() => !twilio.open);
  });

  it('close reports unheard when the turn that took the flag leaves before it finishes', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście');
    rig.events.started();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);

    rig.events.ended('Nie.');
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('');
    expect(rig.live?.close()).toEqual({ lines: [], unanswered: 'Nie.', opening: false, unheard: true });
    await waitUntil(() => !twilio.open);
  });

  it('close does not report unheard for a turn that took the flag when the callee heard part of it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście');
    // Claude has begun this reply, but no audio of it is sent: it is given back and the next turn takes the unheard flag.
    rig.events.started();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);

    rig.events.ended('Nie.');
    expect(rig.agent.turns[2]?.input.previousHeard).toBe('');
    rig.agent.turns[2]?.say('Dwieście złotych, a ulgowy.');
    rig.mouth.speeches[2]?.release(1);
    // One second of audio is sent and one second has played: the first word of the reply was heard.
    vi.setSystemTime(1_002_000);
    expect(rig.live?.close()).toEqual({
      lines: [
        { who: 'callee', text: 'Nie.' },
        { who: 'agent', text: 'Dwieście' },
      ],
      unanswered: null,
      opening: false,
    });
    await waitUntil(() => !twilio.open);
  });

  it('close reports unheard when a cut reply had no words heard and the session ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.mouth.speeches[1]?.release(1);
    // The callee speaks at once: none of the reply has played yet, so the callee heard none of it.
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);
    expect(texts(rig)).toEqual(['Dzień dobry.', 'Ile kosztuje bilet?']);

    expect(rig.live?.close()).toEqual({ lines: [], unanswered: null, opening: false, unheard: true });
    await waitUntil(() => !twilio.open);
  });

  it('close reports unheard when the reply on the line reached the callee in no whole word, and the session ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    // The greeting's one second of audio has played: the reply's audio starts after it on the line.
    vi.setSystemTime(1_001_000);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.mouth.speeches[1]?.release(1);
    // 100 ms of the reply has played: the callee heard no whole word of it.
    vi.setSystemTime(1_001_100);
    expect(rig.live?.close()).toEqual({
      lines: [{ who: 'callee', text: 'Ile kosztuje bilet?' }],
      unanswered: null,
      opening: false,
      unheard: true,
    });
    await waitUntil(() => !twilio.open);
  });

  it('owner words the callee heard do not count as a reply heard after a cut reply', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    vi.setSystemTime(1_001_000);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.mouth.speeches[1]?.release(1);
    // The callee speaks at once: no word of the reply has played, so the cut reply is unheard.
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);

    // An owner line sounds for one second; 600 ms of it has played when the session closes.
    rig.live?.say('Hello there.');
    vi.setSystemTime(1_001_600);
    expect(rig.live?.close()).toEqual({
      lines: [{ who: 'owner', text: 'Hello' }],
      unanswered: null,
      opening: false,
      unheard: true,
    });
    await waitUntil(() => !twilio.open);
  });

  it('a failure freezes the heard time: audio that would play after it is not counted as heard', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    vi.setSystemTime(1_001_000);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.mouth.speeches[1]?.release(1);
    // 300 ms of the one second of audio has played when the agent fails.
    vi.setSystemTime(1_001_300);
    rig.agent.exit('claude exited');
    expect(rig.live?.failed).toBe('agent: claude exited');
    // The call is closed long after: the rest of the audio would have played, but the callee heard only the 300 ms.
    vi.setSystemTime(1_005_000);
    expect(rig.live?.close()).toEqual({
      lines: [{ who: 'callee', text: 'Ile kosztuje bilet?' }],
      unanswered: null,
      opening: false,
      unheard: true,
    });
    await waitUntil(() => !twilio.open);
  });

  it('a reply that plays in full clears the cut flag, so close does not report unheard', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = await startRig();
    const twilio = await beginCall(rig);
    vi.setSystemTime(1_001_000);

    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście złotych, a ulgowy.');
    rig.mouth.speeches[1]?.release(1);
    rig.events.started();
    await waitUntil(() => twilio.count('clear') === 1);

    rig.events.ended('Nie.');
    rig.agent.turns[2]?.say('Rozumiem.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Rozumiem.')));
    expect(rig.live?.close()).toEqual({ lines: [], unanswered: null, opening: false });
    await waitUntil(() => !twilio.open);
  });

  it('close does not report unheard for a begun reply given back on resume, after the greeting was heard', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);

    rig.events.likelyEnded('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście');
    // The callee speaks on: the probe is given back, and the ears give the whole line again. No reply was cut.
    rig.events.resumed();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);

    const rest = rig.live?.close();
    expect(rest).toEqual({ lines: [], unanswered: null, opening: false });
    expect(rest).not.toHaveProperty('unheard');
    await waitUntil(() => !twilio.open);
  });

  it('close leaves unheard out when no reply was cut', async () => {
    const rig = await startRig();
    await beginCall(rig);
    rig.events.ended('Ile kosztuje bilet?');
    const rest = rig.live?.close();
    expect(rest).toEqual({ lines: [], unanswered: 'Ile kosztuje bilet?', opening: false });
    expect(rest).not.toHaveProperty('unheard');
  });

  it('close does not record an owner line that has not sounded', async () => {
    const rig = await startRig();
    await beginCall(rig);
    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście');
    rig.live?.say('Chwila.');
    expect(rig.live?.close()).toEqual({ lines: [], unanswered: 'Ile kosztuje bilet?', opening: false });
  });

  it('the greeting counts as spoken only once Twilio has played it back', async () => {
    const rig = await startRig();
    await rig.open();
    rig.agent.turns[0]?.say('Dzień dobry.');
    rig.agent.turns[0]?.finish();
    const twilio = await rig.connect();
    twilio.start();
    await waitUntil(() => twilio.count('mark') > 0);
    expect(rig.live?.close()?.opening).toBe(true);
  });

  it('the owed words of a kept reply are the final line, not the early one', async () => {
    const rig = await startRig();
    await beginCall(rig);
    rig.events.likelyEnded('dobrze, jutro');
    rig.agent.turns[1]?.say('Do zobaczenia.');
    rig.events.ended('Dobrze. Jutro.');
    expect(rig.live?.close()).toEqual({ lines: [], unanswered: 'Dobrze. Jutro.', opening: false });
  });

  it('a failure in the middle of a reply the callee has not heard gives back the callee line as unanswered', async () => {
    const rig = await startRig();
    await beginCall(rig);
    rig.events.ended('Ile kosztuje bilet?');
    rig.agent.turns[1]?.say('Dwieście');
    rig.agent.exit('claude exited');
    expect(rig.live?.failed).toBe('agent: claude exited');
    expect(rig.live?.close()).toEqual({ lines: [], unanswered: 'Ile kosztuje bilet?', opening: false });
  });

  it('fails the call when the stream connects and no start message comes in time', async () => {
    const rig = await startRig({ handoverMs: 40 });
    await rig.open();
    const twilio = await rig.connect();
    await waitUntil(() => !twilio.open);
    expect(rig.live?.failed).toBe('twilio: no start message');
    await waitUntil(() => rig.writer.record.state === 'failed');
    expect(rig.writer.record.failure).toBe('stream: twilio: no start message');
  });

  it('an owner line restarts the silence count, so two silent periods before it do not add to later ones', async () => {
    const rig = await startRig({ silenceMs: 200 });
    const twilio = await beginCall(rig);
    await sleep(450);
    const marks = twilio.count('mark');
    rig.live?.say('Chwila.');
    await waitUntil(() => twilio.count('mark') > marks);
    twilio.playAll();
    await waitUntil(() => texts(rig).includes('Chwila.'));
    await sleep(300);
    expect(rig.writer.ended).toEqual([]);
  });

  it('close ends the agent, the ears and the mouth', async () => {
    const rig = await startRig();
    await beginCall(rig);
    expect(rig.agent.closed).toBe(false);
    expect(rig.ears.closed).toBe(false);
    expect(rig.mouth.closed).toBe(false);

    rig.live?.close();
    expect(rig.agent.closed).toBe(true);
    expect(rig.ears.closed).toBe(true);
    expect(rig.mouth.closed).toBe(true);
  });

  it('gives the notes and owner lines of a cancelled turn back to the next turn', async () => {
    const rig = await startRig();
    const twilio = await beginCall(rig);
    rig.writer.record = { ...rig.writer.record, notes: ['Nie mów o cenie.'] };

    rig.live?.say('Proszę o bilet.');
    rig.events.likelyEnded('Ile kosztuje bilet?');
    expect(rig.agent.turns[1]?.input.ownerLines).toEqual(['Proszę o bilet.']);
    expect(rig.agent.turns[1]?.input.notes).toEqual(['Nie mów o cenie.']);

    // The probe is cancelled before the agent speaks for it: its notes and owner line go back.
    rig.events.resumed();
    expect(rig.agent.turns[1]?.cancelled).toBe(true);
    rig.events.ended('Ile kosztuje bilet?');
    expect(rig.agent.turns[2]?.input.heard).toBe('Ile kosztuje bilet?');
    expect(rig.agent.turns[2]?.input.ownerLines).toEqual(['Proszę o bilet.']);
    expect(rig.agent.turns[2]?.input.notes).toEqual(['Nie mów o cenie.']);

    rig.agent.turns[2]?.say('Dwieście złotych.');
    rig.agent.turns[2]?.finish();
    await waitUntil(() => (twilio.playAll(), texts(rig).includes('Dwieście złotych.')));
  });
});
