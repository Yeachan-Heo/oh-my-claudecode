import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallManager, CallStore, MockProvider, type CallRecord, type CallState, type LiveCall, type LiveCallWriter, type SpokenLine, type TurnTiming } from '../core.js';
import type { FastAgent, FastAgentOptions, FastReply, FastTurn, FastTurnInput } from '../fast-agent.js';
import { createRelay, type Relay } from '../relay.js';
import { twilioSignature } from '../twilio.js';
import { connectWebSocket, type WsConnection } from '../ws.js';

// Local stand-ins: the Twilio side of the relay (a WebSocket client), the claude session (a fake agent) and the manager
// (a writer that keeps records in memory). Phone numbers, call ids and secrets are invented.
const TOKEN = 'relay-test-token';
const PUBLIC_BASE = 'https://relay.example.test';
const SECRET = 'relay-test-secret-0123456789abcdef';
const CALL_ID = 'call-relay-test-1';
const CALL_SID = 'CA-relay-test-1';
const TO = '+48500000000';

type Message = Record<string, unknown>;
interface Text {
  token: string;
  last: boolean;
  interruptible: boolean;
}
interface TurnContext {
  say(chunk: string): void;
  cancelled(): boolean;
}
type Script = (input: FastTurnInput, context: TurnContext) => Promise<FastReply>;

/** A stand-in for the claude session. Each turn runs the script, which decides what is said and when. */
class FakeAgent implements FastAgent {
  readonly inputs: FastTurnInput[] = [];
  readonly exitListeners: Array<(why: string) => void> = [];
  closed = false;

  constructor(private readonly script: Script) {}

  turn(input: FastTurnInput, onText: (chunk: string) => void): FastTurn {
    this.inputs.push(input);
    let cancelled = false;
    let begun = false;
    const context: TurnContext = {
      say: (chunk) => {
        begun = true;
        if (!cancelled) onText(chunk);
      },
      cancelled: () => cancelled,
    };
    const done = this.script(input, context).then((result) => (cancelled ? 'cancelled' : result));
    return {
      cancel: () => {
        cancelled = true;
      },
      get textStarted() {
        return begun;
      },
      done,
    };
  }

  onExit(listener: (why: string) => void): void {
    this.exitListeners.push(listener);
  }

  close(): void {
    this.closed = true;
  }
}

/** A writer that keeps the records in memory and logs every call the relay makes to it. */
class FakeWriter implements LiveCallWriter {
  readonly records = new Map<string, CallRecord>();
  readonly states: Array<{ callId: string; state: CallState; failure?: string }> = [];
  readonly ended: string[] = [];
  readonly turns: Array<{ callId: string; lines: SpokenLine[]; timing?: TurnTiming }> = [];
  readonly trims: Array<{ callId: string; sent: string; heard: string }> = [];

  get(callId: string): CallRecord {
    const record = this.records.get(callId);
    if (record === undefined) throw new Error(`unknown call ${callId}`);
    return record;
  }

  list(): CallRecord[] {
    return [...this.records.values()];
  }

  setState(
    callId: string,
    state: CallState,
    options: { providerCallId?: string; failure?: string; hungUp?: boolean } = {},
  ): CallRecord {
    this.states.push({ callId, state, failure: options.failure });
    const next: CallRecord = { ...this.get(callId), state };
    if (options.failure !== undefined) next.failure = options.failure;
    this.records.set(callId, next);
    return next;
  }

  async end(callId: string): Promise<CallRecord> {
    this.ended.push(callId);
    return this.get(callId);
  }

  recordTurn(callId: string, lines: readonly SpokenLine[], timing?: TurnTiming): void {
    this.turns.push({ callId, lines: lines.map((line) => ({ ...line })), timing });
  }

  trimLastLine(callId: string, sent: string, heard: string): void {
    this.trims.push({ callId, sent, heard });
  }
}

interface Rig {
  writer: FakeWriter;
  relay: Relay;
  agents: FakeAgent[];
  starts: FastAgentOptions[];
  server: Server;
  port: number;
  lives: LiveCall[];
  clients: WsConnection[];
}

interface Phone {
  live: LiveCall;
  client: WsConnection;
  messages: Message[];
  closed(): boolean;
}

const quiet: Script = async () => reply('');

/** Answers the callee with a farewell that ends the call. The greeting is silent. */
const farewell: Script = async (input, context) => {
  if (input.opening) return reply('');
  context.say('Do widzenia.');
  return { ...reply('Do widzenia.'), hangup: true };
};

/** Says the farewell, then waits past the estimate of its speech before the reply closes with the hang-up. */
const lateFarewell: Script = async (input, context) => {
  if (input.opening) return reply('');
  context.say('Do widzenia.');
  await sleep(1500);
  return { ...reply('Do widzenia.'), hangup: true };
};

function reply(spoken: string, totalMs = 10): FastReply {
  return { spoken, truncated: false, firstTextMs: 5, totalMs };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await sleep(10);
  }
}

async function startRig(
  script: Script,
  limits: { silenceMs?: number; handoverMs?: number; hangupGraceMs?: number; hangupMarginMs?: number } = {},
): Promise<Rig> {
  const writer = new FakeWriter();
  const agents: FakeAgent[] = [];
  const starts: FastAgentOptions[] = [];
  const relay = createRelay({
    manager: writer,
    authToken: TOKEN,
    publicBaseUrl: PUBLIC_BASE,
    model: 'haiku',
    startAgent: async (options) => {
      starts.push(options);
      const agent = new FakeAgent(script);
      agents.push(agent);
      return agent;
    },
    silenceMs: limits.silenceMs ?? 60_000,
    handoverMs: limits.handoverMs ?? 60_000,
    hangupGraceMs: limits.hangupGraceMs ?? 400,
    hangupMarginMs: limits.hangupMarginMs ?? 3_000,
  });
  const server = createServer();
  server.on('upgrade', (request, socket, head) => {
    relay.upgrade(new URL(request.url ?? '/', 'http://127.0.0.1').pathname, request, socket, head);
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  return { writer, relay, agents, starts, server, port, lives: [], clients: [] };
}

function callRecord(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    callId: CALL_ID,
    provider: 'twilio',
    to: TO,
    task: 'umów wizytę',
    policy: 'safe-read-only',
    mode: 'fast',
    state: 'answered',
    providerCallId: CALL_SID,
    streamSecret: SECRET,
    createdAt: '2026-12-27T09:00:00.000Z',
    updatedAt: '2026-12-27T09:00:00.000Z',
    notes: [],
    transcript: [],
    ...overrides,
  };
}

async function openCall(rig: Rig, overrides: Partial<CallRecord> = {}): Promise<LiveCall> {
  const record = callRecord(overrides);
  rig.writer.records.set(record.callId, record);
  const live = await rig.relay.open(record);
  rig.lives.push(live);
  return live;
}

function goodSignature(secret: string): string {
  return twilioSignature(TOKEN, `wss://relay.example.test/voice/relay/${secret}`, {});
}

function dial(rig: Rig, secret: string, signature: string): Promise<WsConnection> {
  return connectWebSocket(`ws://127.0.0.1:${rig.port}/voice/relay/${secret}`, { 'X-Twilio-Signature': signature }).then(
    (client) => {
      rig.clients.push(client);
      return client;
    },
  );
}

/** Opens the call, dials the relay with a good signature and collects what Twilio receives. */
async function connectCall(rig: Rig, overrides: Partial<CallRecord> = {}): Promise<Phone> {
  const live = await openCall(rig, overrides);
  const client = await dial(rig, SECRET, goodSignature(SECRET));
  const messages: Message[] = [];
  let closed = false;
  client.on('message', (text: string) => {
    messages.push(JSON.parse(text) as Message);
  });
  client.on('close', () => {
    closed = true;
  });
  return { live, client, messages, closed: () => closed };
}

function send(client: WsConnection, message: Message): void {
  client.send(JSON.stringify(message));
}

/** Sends setup and waits until the relay has taken it. A quiet agent's empty greeting is recorded at that point. */
async function setUp(current: Rig, phone: Phone): Promise<void> {
  send(phone.client, setupMessage());
  await waitUntil(() => current.writer.turns.length > 0);
}

function setupMessage(callSid: string = CALL_SID): Message {
  return {
    type: 'setup',
    sessionId: 'VX-relay-test',
    accountSid: 'AC-relay-test',
    parentCallSid: '',
    callSid,
    from: '+48500000001',
    to: TO,
    direction: 'outbound-api',
    callStatus: 'IN-PROGRESS',
    customParameters: {},
  };
}

function prompt(voicePrompt: string): Message {
  return { type: 'prompt', voicePrompt, lang: 'pl-PL', last: true };
}

function texts(messages: Message[]): Text[] {
  return messages
    .filter((message) => message.type === 'text')
    .map((message) => ({
      token: message.token as string,
      last: message.last as boolean,
      interruptible: message.interruptible as boolean,
    }));
}

function tokens(messages: Message[]): string[] {
  return texts(messages).map((text) => text.token);
}

function endReason(messages: Message[]): string | undefined {
  const end = messages.find((message) => message.type === 'end');
  if (end === undefined) return undefined;
  return (JSON.parse(String(end.handoffData)) as { reason: string }).reason;
}

/** The lines of each recorded turn, without the turns that recorded nothing. */
function lineTurns(writer: FakeWriter): SpokenLine[][] {
  return writer.turns.map((turn) => turn.lines).filter((lines) => lines.length > 0);
}

describe('fast call relay', () => {
  let rig: Rig | undefined;

  afterEach(async () => {
    const current = rig;
    rig = undefined;
    if (current === undefined) return;
    for (const client of current.clients) client.close();
    for (const live of current.lives) live.close();
    await new Promise<void>((resolve) => current.server.close(() => resolve()));
  });

  it('refuses a connection whose Twilio signature is wrong', async () => {
    const current = await startRig(quiet);
    rig = current;
    await openCall(current);
    await expect(dial(current, SECRET, 'not-the-signature')).rejects.toThrow('HTTP 403');
  });

  it('refuses a connection to a secret that no open call holds', async () => {
    const current = await startRig(quiet);
    rig = current;
    await openCall(current);
    const other = 'relay-test-unknown-secret';
    await expect(dial(current, other, goodSignature(other))).rejects.toThrow('HTTP 404');
  });

  it('refuses a second connection to a call that already has one', async () => {
    const current = await startRig(quiet);
    rig = current;
    await openCall(current);
    const first = await dial(current, SECRET, goodSignature(SECRET));
    await expect(dial(current, SECRET, goodSignature(SECRET))).rejects.toThrow('HTTP 409');
    expect(first.isOpen).toBe(true);
  });

  it('refuses a connection while the call is not answered yet', async () => {
    const current = await startRig(quiet);
    rig = current;
    await openCall(current, { state: 'ringing' });
    await expect(dial(current, SECRET, goodSignature(SECRET))).rejects.toThrow('HTTP 409');
  });

  it('closes a connection whose setup names another call', async () => {
    const current = await startRig(quiet);
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage('CA-relay-other'));
    await waitUntil(() => phone.closed());
    expect(texts(phone.messages)).toEqual([]);
  });

  it('speaks the greeting after setup, and the greeting cannot be interrupted', async () => {
    const current = await startRig(async (input, context) => {
      if (!input.opening) return reply('');
      context.say('Dzień dobry.');
      return reply('Dzień dobry.');
    });
    rig = current;
    const phone = await connectCall(current);
    await sleep(50);
    expect(phone.messages).toEqual([]);
    send(phone.client, setupMessage());
    await waitUntil(() => texts(phone.messages).some((text) => text.last));
    expect(texts(phone.messages)).toEqual([
      { token: 'Dzień dobry.', last: false, interruptible: false },
      { token: '', last: true, interruptible: false },
    ]);
  });

  it('sends the chunks of a reply in order, with exactly one last token', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Dobry');
      await sleep(5);
      context.say(' wieczór');
      await sleep(5);
      context.say('.');
      return reply('Dobry wieczór.');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile to kosztuje?'));
    await waitUntil(() => texts(phone.messages).some((text) => text.last));
    expect(texts(phone.messages)).toEqual([
      { token: 'Dobry', last: false, interruptible: true },
      { token: ' wieczór', last: false, interruptible: true },
      { token: '.', last: false, interruptible: true },
      { token: '', last: true, interruptible: true },
    ]);
    expect(texts(phone.messages).filter((text) => text.last)).toHaveLength(1);
  });

  it('after an interrupt sends no old text, and cuts the last line to what the callee heard', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Pierwsze zdanie.');
      // Long enough that the interrupt below arrives before the second chunk is produced.
      await sleep(300);
      context.say(' Drugie zdanie.');
      return reply('Pierwsze zdanie. Drugie zdanie.');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile kosztuje?'));
    await waitUntil(() => tokens(phone.messages).includes('Pierwsze zdanie.'));
    send(phone.client, { type: 'interrupt', utteranceUntilInterrupt: 'Pierwsze', durationUntilInterruptMs: 300 });
    await sleep(400);
    expect(tokens(phone.messages)).toEqual(['Pierwsze zdanie.']);
    expect(current.writer.trims).toEqual([{ callId: CALL_ID, sent: 'Pierwsze zdanie.', heard: 'Pierwsze' }]);
    const cut = current.writer.turns.find((turn) => turn.timing?.interrupted === true);
    expect(cut?.lines).toEqual([
      { who: 'callee', text: 'Ile kosztuje?' },
      { who: 'agent', text: 'Pierwsze zdanie.' },
    ]);
  });

  it('a turn cancelled before its text gives back the cut, the owner line and the notes it was given, once', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      if (input.heard === 'Ile?') {
        context.say('Pierwsze zdanie.');
        await sleep(300);
        return reply('Pierwsze zdanie.');
      }
      await sleep(300);
      if (context.cancelled()) return reply('');
      context.say('Odpowiedź.');
      return reply('Odpowiedź.');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);

    send(phone.client, prompt('Ile?'));
    await waitUntil(() => tokens(phone.messages).includes('Pierwsze zdanie.'));
    send(phone.client, { type: 'interrupt', utteranceUntilInterrupt: 'Pierwsze', durationUntilInterruptMs: 300 });
    await sleep(50);
    current.writer.get(CALL_ID).notes.push('Oddzwoń po południu.');

    send(phone.client, prompt('Ile kosztuje?'));
    await sleep(50);
    phone.live.say('Chwila.');
    send(phone.client, prompt('Halo?'));
    await waitUntil(() => tokens(phone.messages).includes('Odpowiedź.'));

    const [, , cancelled, next] = current.agents[0].inputs;
    expect(cancelled).toMatchObject({ heard: 'Ile kosztuje?', previousHeard: 'Pierwsze', ownerLines: [] });
    expect(cancelled?.notes).toEqual(['Oddzwoń po południu.']);
    expect(next).toMatchObject({ heard: 'Ile kosztuje? Halo?', previousHeard: 'Pierwsze', ownerLines: ['Chwila.'] });
    expect(next?.notes).toEqual(['Oddzwoń po południu.']);
  });

  it('a turn cancelled before its text, while the call is not connected, is not repeated: the callee words are recorded once', async () => {
    const current = await startRig(async (input, context) => {
      if (input.heard === 'Ile?') {
        context.say('Odpowiedź.');
        await sleep(300);
        return reply('Odpowiedź.');
      }
      if (input.heard === 'Ile kosztuje?') {
        context.say('Dobrze.');
        return reply('Dobrze.');
      }
      return reply('');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, prompt('Ile?'));
    await sleep(50);
    send(phone.client, prompt('Ile kosztuje?'));
    await sleep(50);
    await setUp(current, phone);
    await waitUntil(() => tokens(phone.messages).includes(''));

    const inputs = current.agents[0].inputs;
    expect(inputs.map((input) => input.heard)).toEqual([null, 'Ile?', 'Ile kosztuje?']);
    // The greeting was never spoken, so the next turn opens the conversation; the cut turn had begun, so it keeps its words.
    expect(inputs.map((input) => input.opening)).toEqual([true, true, false]);
    expect(inputs[2]?.previousHeard).toBe('');
    expect(tokens(phone.messages)).toEqual(['Dobrze.', '']);
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await waitUntil(() => lineTurns(current.writer).flat().filter((line) => line.who === 'callee').length === 2);
    const callee = lineTurns(current.writer).flat().filter((line) => line.who === 'callee');
    expect(callee.map((line) => line.text)).toEqual(['Ile?', 'Ile kosztuje?']);
  });

  it('two turns cancelled before their text in a row give back the callee words, the owner line and the notes once each', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      if (input.heard?.endsWith('Halo?')) {
        context.say('Odpowiedź.');
        return reply('Odpowiedź.');
      }
      await sleep(300);
      return reply('');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    phone.live.say('Chwila.');

    send(phone.client, prompt('Ile?'));
    await sleep(50);
    send(phone.client, prompt('Ile kosztuje?'));
    await sleep(50);
    send(phone.client, prompt('Halo?'));
    await waitUntil(() => tokens(phone.messages).includes('Odpowiedź.'));

    const inputs = current.agents[0].inputs.slice(1);
    expect(inputs.map((input) => input.heard)).toEqual(['Ile?', 'Ile? Ile kosztuje?', 'Ile? Ile kosztuje? Halo?']);
    expect(inputs.map((input) => input.ownerLines)).toEqual([['Chwila.'], ['Chwila.'], ['Chwila.']]);
  });

  it('a reply claude has begun and that was already sent is not repeated: its callee words are recorded with it', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      if (input.heard === 'Ile?') {
        context.say('Pierwsze.');
        await sleep(300);
        return reply('Pierwsze.');
      }
      context.say('Dobrze.');
      return reply('Dobrze.');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    phone.live.say('Chwila.');

    send(phone.client, prompt('Ile?'));
    await waitUntil(() => tokens(phone.messages).includes('Pierwsze.'));
    send(phone.client, prompt('Ile kosztuje?'));
    await waitUntil(() => tokens(phone.messages).includes('Dobrze.'));
    await sleep(50);

    const inputs = current.agents[0].inputs.slice(1);
    expect(inputs[1]).toMatchObject({ heard: 'Ile kosztuje?', ownerLines: [] });
    expect(inputs[1]?.previousHeard).toBeUndefined();
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await waitUntil(() => lineTurns(current.writer).flat().filter((line) => line.who === 'callee').length === 2);
    const callee = lineTurns(current.writer).flat().filter((line) => line.who === 'callee');
    expect(callee.map((line) => line.text)).toEqual(['Ile?', 'Ile kosztuje?']);
  });

  it('closing a call while a reply has begun but sent no text gives the callee words back to the rest, and records nothing', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      // Claude begins the reply with a delta that has no spoken text: nothing goes to Twilio.
      context.say('');
      await sleep(300);
      return reply('Odpowiedź.');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Ile kosztuje?'));
    await waitUntil(() => current.agents[0].inputs.length === 2);

    const rest = phone.live.close();
    expect(rest.unanswered).toBe('Ile kosztuje?');
    expect(lineTurns(current.writer)).toEqual([]);
  });

  it('a failure before any text is sent hands the callee words to the rest, and records nothing while the call fails', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('');
      await sleep(50);
      throw new Error('zły JSON od modelu');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Ile kosztuje?'));
    await waitUntil(() => phone.live.failed !== undefined);

    const rest = phone.live.close();
    expect(rest.unanswered).toBe('Ile kosztuje?');
    expect(lineTurns(current.writer)).toEqual([]);
  });

  it('a reply to callee words, given back opening, is not the greeting: it can be interrupted and can end the call', async () => {
    const current = await startRig(
      async (input, context) => {
        if (input.heard === null) {
          // The greeting is still being prepared when the callee speaks, so it is given back.
          await sleep(300);
          if (context.cancelled()) return reply('');
          context.say('Dzień dobry.');
          return reply('Dzień dobry.');
        }
        context.say('Do widzenia.');
        return { ...reply('Do widzenia.'), hangup: true };
      },
      { hangupMarginMs: 300 },
    );
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Halo, kto mówi?'));
    await waitUntil(() => current.writer.ended.length === 1);

    expect(current.agents[0].inputs[1]).toMatchObject({ heard: 'Halo, kto mówi?', opening: true });
    expect(texts(phone.messages).find((text) => text.token === 'Do widzenia.')?.interruptible).toBe(true);
  });

  it('joins two prompts in a row into one reply', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      await sleep(40);
      if (context.cancelled()) return reply('');
      context.say('Odpowiedź.');
      return reply('Odpowiedź.');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile kosztuje?'));
    send(phone.client, prompt('a na jutro?'));
    await waitUntil(() => texts(phone.messages).some((text) => text.last));
    await sleep(100);
    expect(tokens(phone.messages)).toEqual(['Odpowiedź.', '']);
    const heard = current.agents[0].inputs.filter((input) => !input.opening).map((input) => input.heard);
    expect(heard).toEqual(['Ile kosztuje?', 'Ile kosztuje? a na jutro?']);
  });

  it('speaks an owner line in the middle of a reply as a turn of its own', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Już sprawdzam.');
      await sleep(200);
      if (context.cancelled()) return reply('Już sprawdzam.');
      context.say(' Wynik.');
      return reply('Już sprawdzam. Wynik.');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => tokens(phone.messages).includes('Już sprawdzam.'));
    phone.live.say('Oddzwoń jutro.');
    await waitUntil(() => tokens(phone.messages).includes('Oddzwoń jutro.'));
    await sleep(250);
    expect(texts(phone.messages)).toEqual([
      { token: 'Już sprawdzam.', last: false, interruptible: true },
      { token: '', last: true, interruptible: true },
      { token: 'Oddzwoń jutro.', last: true, interruptible: false },
    ]);
    expect(lineTurns(current.writer)).toEqual([
      [
        { who: 'callee', text: 'Ile?' },
        { who: 'agent', text: 'Już sprawdzam.' },
      ],
      [{ who: 'owner', text: 'Oddzwoń jutro.' }],
    ]);
  });

  it('ends the call once the farewell has been spoken, and records the farewell before the end', async () => {
    const current = await startRig(farewell, { hangupMarginMs: 600 });
    rig = current;
    const recordedBeforeEnd: boolean[] = [];
    const endCall = current.writer.end.bind(current.writer);
    current.writer.end = async (callId: string) => {
      recordedBeforeEnd.push(current.writer.turns.some((turn) => turn.lines.some((line) => line.text === 'Do widzenia.')));
      return endCall(callId);
    };
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    const farewellSentAt = Date.now();
    // The estimate of the farewell is about one second and the margin 600 ms, so the call is still open here.
    await sleep(300);
    expect(current.writer.ended).toEqual([]);
    await waitUntil(() => current.writer.ended.length === 1);
    expect(Date.now() - farewellSentAt).toBeGreaterThanOrEqual(600);
    expect(Date.now() - farewellSentAt).toBeGreaterThanOrEqual(1500);
    expect(recordedBeforeEnd).toEqual([true]);
    await sleep(100);
    expect(current.writer.ended).toEqual([CALL_ID]);
  });

  it('ends the call when Twilio reports the end of the farewell, without waiting for the estimate', async () => {
    const current = await startRig(farewell);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    await sleep(100);
    const offAt = Date.now();
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await waitUntil(() => current.writer.ended.length === 1);
    expect(Date.now() - offAt).toBeLessThan(500);
  });

  it('the end of the farewell speech ends the call once, after the grace time', async () => {
    const current = await startRig(farewell);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    const offAt = Date.now();
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await waitUntil(() => current.writer.ended.length === 1);
    expect(Date.now() - offAt).toBeGreaterThanOrEqual(350);
    await sleep(600);
    expect(current.writer.ended).toEqual([CALL_ID]);
  });

  it('an interrupt right after the end event keeps the call open and records the cut farewell', async () => {
    const current = await startRig(farewell);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    send(phone.client, { type: 'interrupt', utteranceUntilInterrupt: 'Do', durationUntilInterruptMs: 100 });
    await waitUntil(() => current.writer.turns.some((turn) => turn.timing?.interrupted === true));
    await sleep(600);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
    expect(current.writer.trims).toEqual([{ callId: CALL_ID, sent: 'Do widzenia.', heard: 'Do' }]);
    const cut = current.writer.turns.find((turn) => turn.timing?.interrupted === true);
    expect(cut?.lines).toEqual([
      { who: 'callee', text: 'Dziękuję, to wszystko.' },
      { who: 'agent', text: 'Do widzenia.' },
    ]);
  });

  it('a callee line inside the grace time after the end event keeps the call open', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      if (input.heard === 'Dziękuję, to wszystko.') {
        context.say('Do widzenia.');
        return { ...reply('Do widzenia.'), hangup: true };
      }
      context.say('Chwileczkę.');
      return reply('Chwileczkę.');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await sleep(100);
    send(phone.client, prompt('Jeszcze jedno pytanie.'));
    await waitUntil(() => tokens(phone.messages).includes('Chwileczkę.'));
    await sleep(1000);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('a callee line after a farewell cancels its hang-up, so the reply that follows does not end the call', async () => {
    const current = await startRig(
      async (input, context) => {
        if (input.opening) return reply('');
        if (input.heard === 'Dziękuję, to wszystko.') {
          context.say('Do widzenia.');
          return { ...reply('Do widzenia.'), hangup: true };
        }
        context.say('Chwileczkę.');
        return reply('Chwileczkę.');
      },
      { hangupMarginMs: 300 },
    );
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await sleep(100);
    send(phone.client, prompt('Jeszcze jedno pytanie.'));
    await waitUntil(() => tokens(phone.messages).includes('Chwileczkę.'));
    await sleep(1500);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('an owner line after a farewell cancels its hang-up, so the call stays open while the owner speaks', async () => {
    const current = await startRig(farewell, { hangupMarginMs: 300 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await sleep(100);
    phone.live.say('Chwila.');
    await sleep(1500);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('a farewell whose speech runs out without the end event ends the call only after the margin', async () => {
    const current = await startRig(farewell, { hangupMarginMs: 1000 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    const sentAt = Date.now();
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    // The estimate of the farewell is about one second, so the margin ends the call about two seconds after it was sent.
    await sleep(1500);
    expect(current.writer.ended).toEqual([]);
    await waitUntil(() => current.writer.ended.length === 1);
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(1900);
  });

  it('a late farewell whose speech ran out without the end event ends the call after the margin, not the grace time', async () => {
    const current = await startRig(lateFarewell, { hangupMarginMs: 1000 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes('Do widzenia.'));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    // The estimate of the farewell runs out after one second; the reply closes with the hang-up at 1.5 s, and no off event comes.
    await waitUntil(() => tokens(phone.messages).includes(''));
    const closedAt = Date.now();
    await sleep(600);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
    await waitUntil(() => current.writer.ended.length === 1);
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(900);
  });

  it('a late farewell whose end event came before the close ends the call after the grace time, not the margin', async () => {
    const current = await startRig(lateFarewell, { hangupMarginMs: 1000 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes('Do widzenia.'));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await waitUntil(() => tokens(phone.messages).includes(''));
    const closedAt = Date.now();
    await waitUntil(() => current.writer.ended.length === 1);
    const delay = Date.now() - closedAt;
    expect(delay).toBeGreaterThanOrEqual(350);
    expect(delay).toBeLessThan(900);
  });

  it('a callee line before the farewell is spoken keeps the call open', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      if (input.heard === 'Dziękuję, to wszystko.') {
        context.say('Do widzenia.');
        return { ...reply('Do widzenia.'), hangup: true };
      }
      context.say('Chwileczkę.');
      return reply('Chwileczkę.');
    }, { hangupMarginMs: 100 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, prompt('Jeszcze jedno pytanie.'));
    await waitUntil(() => tokens(phone.messages).includes('Chwileczkę.'));
    await sleep(2500);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('a callee interrupt before the farewell is spoken keeps the call open', async () => {
    const current = await startRig(farewell, { hangupMarginMs: 100 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'interrupt', utteranceUntilInterrupt: 'Do', durationUntilInterruptMs: 100 });
    await sleep(1200);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('an owner line before the farewell is spoken keeps the call open', async () => {
    const current = await startRig(farewell, { hangupMarginMs: 100 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    phone.live.say('Oddzwoń jutro.');
    await sleep(3000);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('the greeting cannot end the call, even with the field set', async () => {
    const current = await startRig(async (input, context) => {
      if (!input.opening) return reply('');
      context.say('Dzień dobry.');
      return { ...reply('Dzień dobry.'), hangup: true };
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    await waitUntil(() => tokens(phone.messages).includes(''));
    await sleep(1200);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('a farewell without the field does not end the call', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Do widzenia.');
      return reply('Do widzenia.');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    await sleep(1200);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('a speaking-off event with no speaking-on event after the farewell does not end the call in the grace time', async () => {
    const current = await startRig(farewell);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await sleep(1000);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('a callee line that comes while the reply that ends the call is still in progress keeps the call open', async () => {
    const current = await startRig(
      async (input, context) => {
        if (input.opening) return reply('');
        if (input.heard === 'Dziękuję, to wszystko.') {
          context.say('Do widzenia.');
          await sleep(300);
          return { ...reply('Do widzenia.'), hangup: true };
        }
        return reply('');
      },
      { hangupMarginMs: 100 },
    );
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes('Do widzenia.'));
    send(phone.client, { type: 'prompt', voicePrompt: 'a jeszcze', lang: 'pl-PL', last: false });
    await sleep(1500);
    expect(current.writer.ended).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('an owner line is refused while the call is being ended, and accepted again when the hang-up fails', async () => {
    const current = await startRig(farewell, { hangupMarginMs: 100 });
    rig = current;
    let refuse: (error: Error) => void = () => undefined;
    current.writer.end = (callId: string) => {
      current.writer.ended.push(callId);
      return new Promise<CallRecord>((_, reject) => {
        refuse = reject;
      });
    };
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => current.writer.ended.length === 1);
    expect(() => phone.live.say('Oddzwoń jutro.')).toThrow('the call is ending');
    refuse(new Error('the provider refused the hang-up'));
    await sleep(20);
    expect(() => phone.live.say('Oddzwoń jutro.')).not.toThrow();
  });

  it('a failed hang-up leaves the call open, as the silence counter does', async () => {
    const current = await startRig(farewell, { hangupMarginMs: 100 });
    rig = current;
    current.writer.end = async () => {
      throw new Error('the provider refused the hang-up');
    };
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    await sleep(1200);
    expect(phone.closed()).toBe(false);
    expect(phone.live.failed).toBeUndefined();
  });

  it('a session that failed does not end the call with a farewell still pending', async () => {
    const current = await startRig(farewell);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'error', description: 'speech service stopped' });
    await waitUntil(() => endReason(phone.messages) !== undefined);
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await sleep(100);
    expect(current.writer.ended).toEqual([]);
  });

  it('a failed agent turn ends the session with the reason and leaves the record open', async () => {
    const current = await startRig(async (input) => {
      if (input.opening) return reply('');
      throw new Error('zły JSON od modelu');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => endReason(phone.messages) !== undefined);
    expect(endReason(phone.messages)).toBe('zły JSON od modelu');
    expect(() => phone.live.say('Halo')).toThrow('say the line again');
    expect(current.writer.states).toEqual([]);
    expect(phone.closed()).toBe(false);
  });

  it('an error message from Twilio ends the session with its description', async () => {
    const current = await startRig(quiet);
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    await waitUntil(() => current.writer.turns.length > 0);
    send(phone.client, { type: 'error', description: 'speech service stopped' });
    await waitUntil(() => endReason(phone.messages) !== undefined);
    expect(endReason(phone.messages)).toBe('twilio: speech service stopped');
    expect(current.writer.states).toEqual([]);
  });

  it('a callee line after a failure is kept for the close, as unanswered words', async () => {
    const current = await startRig(quiet);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, { type: 'error', description: 'speech service stopped' });
    await waitUntil(() => endReason(phone.messages) !== undefined);
    send(phone.client, prompt('Halo?'));
    await sleep(50);
    expect(phone.live.close()).toEqual({ lines: [], unanswered: 'Halo?', opening: false });
  });

  it('a failure in the middle of a reply closes the spoken text before the end message', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Dobry');
      await sleep(300);
      return reply('Dobry');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => tokens(phone.messages).includes('Dobry'));
    send(phone.client, { type: 'error', description: 'speech service stopped' });
    await waitUntil(() => endReason(phone.messages) !== undefined);
    expect(texts(phone.messages)).toEqual([
      { token: 'Dobry', last: false, interruptible: true },
      { token: '', last: true, interruptible: true },
    ]);
    expect(phone.messages.slice(-2).map((message) => message.type)).toEqual(['text', 'end']);
  });

  it('a failed write of the failed state does not stop the call from being ended', async () => {
    const current = await startRig(quiet, { handoverMs: 50 });
    rig = current;
    current.writer.setState = () => {
      throw new Error('the record is locked');
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const phone = await connectCall(current);
      await setUp(current, phone);
      send(phone.client, { type: 'error', description: 'speech service stopped' });
      await waitUntil(() => current.writer.ended.length === 1);
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('fails the call with the reason when no action follows the end within the handover time', async () => {
    const current = await startRig(
      async (input) => {
        if (input.opening) return reply('');
        throw new Error('zły JSON od modelu');
      },
      { handoverMs: 60 },
    );
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => current.writer.states.length === 1);
    expect(current.writer.states).toEqual([{ callId: CALL_ID, state: 'failed', failure: 'fast: zły JSON od modelu' }]);
    expect(current.writer.ended).toEqual([CALL_ID]);
    expect(phone.live.failed).toBe('zły JSON od modelu');
  });

  it('a line of the owner starts the count of silent periods again', async () => {
    const current = await startRig(quiet, { silenceMs: 300 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    // Two silent periods pass before the owner speaks.
    await sleep(700);
    expect(current.writer.ended).toEqual([]);
    phone.live.say('Dobry.');
    // The speech of the line takes about 500 ms; a third period counted from before it would end the call before this check.
    await sleep(1000);
    expect(current.writer.ended).toEqual([]);
    await waitUntil(() => current.writer.ended.length === 1);
  });

  it('the silence counter pauses while the agent speaks', async () => {
    const current = await startRig(quiet, { silenceMs: 50 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    phone.live.say('Halo.');
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    // Three periods of 50 ms would have passed by now if the counter had run during the speech.
    await sleep(250);
    expect(current.writer.ended).toEqual([]);
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await waitUntil(() => current.writer.ended.length === 1);
  });

  it('the silence counter runs again once the estimated speech has passed, when the speaking-off event never comes', async () => {
    const current = await startRig(quiet, { silenceMs: 100 });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    phone.live.say('Halo.');
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    await waitUntil(() => current.writer.ended.length === 1);
  });

  it('the silence counter pauses while the agent thinks', async () => {
    const current = await startRig(
      async (input, context) => {
        if (input.opening) return reply('');
        await sleep(350);
        context.say('Zaraz.');
        return reply('Zaraz.');
      },
      { silenceMs: 100 },
    );
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile to?'));
    await waitUntil(() => tokens(phone.messages).includes('Zaraz.'));
    // Three silent periods of 100 ms have passed by now if the counter had run during the 350 ms of thought.
    expect(current.writer.ended).toEqual([]);
    await waitUntil(() => current.writer.ended.length === 1);
  });

  it('ends the call after three silent periods', async () => {
    const current = await startRig(quiet, { silenceMs: 100 });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    const started = Date.now();
    await waitUntil(() => current.writer.ended.length === 1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(current.writer.ended).toEqual([CALL_ID]);
  });

  it('starts no agent for policy none, and speaks only the owner lines', async () => {
    const current = await startRig(quiet);
    rig = current;
    const phone = await connectCall(current, { policy: 'none' });
    send(phone.client, setupMessage());
    send(phone.client, prompt('Dzień dobry'));
    await waitUntil(() => current.writer.turns.some((turn) => turn.lines.some((line) => line.who === 'callee')));
    phone.live.say('Halo');
    await waitUntil(() => tokens(phone.messages).includes('Halo'));
    expect(current.starts).toEqual([]);
    expect(texts(phone.messages)).toEqual([{ token: 'Halo', last: true, interruptible: false }]);
    expect(lineTurns(current.writer)).toEqual([[{ who: 'callee', text: 'Dzień dobry' }], [{ who: 'owner', text: 'Halo' }]]);
  });

  it('close hands back the lines that were spoken and not recorded, and then nothing', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Zaraz.');
      await sleep(300);
      return reply('Zaraz.');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => tokens(phone.messages).includes('Zaraz.'));
    expect(phone.live.close()).toEqual({
      lines: [
        { who: 'callee', text: 'Ile?' },
        { who: 'agent', text: 'Zaraz.' },
      ],
      unanswered: null,
      opening: false,
      timing: { totalMs: expect.any(Number), firstSentMs: expect.any(Number) },
    });
    expect(phone.live.close()).toEqual({ lines: [], unanswered: null, opening: false });
    expect(current.agents[0].closed).toBe(true);
    await waitUntil(() => phone.closed());
  });

  it('close hands back the callee words that got no reply', async () => {
    const current = await startRig(async (input) => {
      if (input.opening) return reply('');
      await sleep(300);
      return reply('');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => current.agents[0].inputs.length === 2);
    expect(phone.live.close()).toEqual({ lines: [], unanswered: 'Ile?', opening: false });
  });

  it('a failed write of an interrupted reply keeps its lines for the close, and fails the call', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Pierwsze zdanie.');
      return reply('Pierwsze zdanie.');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    current.writer.recordTurn = () => {
      throw new Error('zapis odmówiony');
    };
    send(phone.client, { type: 'interrupt', utteranceUntilInterrupt: 'Pierwsze', durationUntilInterruptMs: 100 });
    await waitUntil(() => phone.live.failed !== undefined);
    expect(phone.live.failed).toBe('zapis odmówiony');
    expect(phone.live.close().lines).toEqual([
      { who: 'callee', text: 'Ile?' },
      { who: 'agent', text: 'Pierwsze zdanie.' },
    ]);
  });

  it('a failed write before a new turn starts no turn, and the callee words wait for the close', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      if (input.heard === 'Ile?') {
        context.say('Pierwsze zdanie.');
        return reply('Pierwsze zdanie.');
      }
      context.say('Drugie.');
      return reply('Drugie.');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    current.writer.recordTurn = () => {
      throw new Error('zapis odmówiony');
    };
    send(phone.client, prompt('Halo?'));
    await waitUntil(() => phone.live.failed !== undefined);
    await sleep(100);
    expect(tokens(phone.messages)).not.toContain('Drugie.');
    expect(current.agents[0].inputs.map((input) => input.heard)).toEqual([null, 'Ile?']);
    const rest = phone.live.close();
    expect(rest.lines).toEqual([
      { who: 'callee', text: 'Ile?' },
      { who: 'agent', text: 'Pierwsze zdanie.' },
    ]);
    expect(rest.unanswered).toBe('Halo?');
  });

  it('an interrupt before any word of the reply is reported by the close as unheard', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Pierwsze zdanie.');
      return reply('Pierwsze zdanie.');
    });
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'interrupt', utteranceUntilInterrupt: '', durationUntilInterruptMs: 0 });
    await waitUntil(() => current.writer.trims.length === 1);
    expect(phone.live.close()).toEqual({ lines: [], unanswered: null, opening: false, unheard: true });
  });

  it('close hands back the timing of the farewell that was spoken and not recorded', async () => {
    const current = await startRig(farewell);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    send(phone.client, prompt('Dziękuję, to wszystko.'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    const rest = phone.live.close();
    expect(rest.lines).toEqual([
      { who: 'callee', text: 'Dziękuję, to wszystko.' },
      { who: 'agent', text: 'Do widzenia.' },
    ]);
    expect(rest.timing).toEqual({ totalMs: 10, firstTextMs: 5, firstSentMs: expect.any(Number) });
  });

  it('a line that is said but not recorded throws the record failure, and is not said again', async () => {
    const current = await startRig(quiet);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);
    current.writer.recordTurn = () => {
      throw new Error('disk full');
    };
    expect(() => phone.live.say('Halo.')).toThrow('the line was said but is not recorded: disk full');
    await waitUntil(() => tokens(phone.messages).includes('Halo.'));
    expect(tokens(phone.messages).filter((token) => token === 'Halo.')).toHaveLength(1);
  });

  it('a line of the owner after the greeting was given up does not owe the greeting to the next turn', async () => {
    const current = await startRig(async (input, context) => {
      if (!input.opening) return reply('');
      await sleep(300);
      context.say('Dzień dobry.');
      return reply('Dzień dobry.');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    await sleep(50);
    phone.live.say('Halo.');
    expect(phone.live.close()).toEqual({ lines: [], unanswered: null, opening: false });
  });

  it('close before the greeting is spoken hands back the opening', async () => {
    const current = await startRig(async (input, context) => {
      if (!input.opening) return reply('');
      await sleep(300);
      context.say('Dzień dobry.');
      return reply('Dzień dobry.');
    });
    rig = current;
    const live = await openCall(current);
    await waitUntil(() => current.agents[0].inputs.length === 1);
    expect(live.close()).toEqual({ lines: [], unanswered: null, opening: true });
  });

  it('times a reply with the agent total, not with the moment the reply is recorded', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Dobry.');
      return reply('Dobry.', 5000);
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile?'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    // The reply waits unrecorded until the speech ends, so the record is written about 300 ms after the agent finished.
    await sleep(300);
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await waitUntil(() => current.writer.turns.some((turn) => turn.lines.some((line) => line.who === 'agent')));
    const turn = current.writer.turns.find((entry) => entry.lines.some((line) => line.who === 'agent'));
    expect(turn?.timing?.totalMs).toBe(5000);
  });

  it('records the greeting without turn timing, because the time spent dialling is not a turn', async () => {
    const current = await startRig(async (input, context) => {
      if (!input.opening) return reply('');
      context.say('Dzień dobry.');
      return reply('Dzień dobry.');
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    await waitUntil(() => tokens(phone.messages).includes(''));
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'on' });
    send(phone.client, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await waitUntil(() => current.writer.turns.length === 1);
    expect(current.writer.turns[0].lines).toEqual([{ who: 'agent', text: 'Dzień dobry.' }]);
    expect(current.writer.turns[0].timing).toBeUndefined();
  });

  it('times an interrupted reply to the interruption, even when the agent had already reported its total', async () => {
    const current = await startRig(async (input, context) => {
      if (input.opening) return reply('');
      context.say('Pierwsze zdanie.');
      return reply('Pierwsze zdanie.', 5000);
    });
    rig = current;
    const phone = await connectCall(current);
    send(phone.client, setupMessage());
    send(phone.client, prompt('Ile kosztuje?'));
    await waitUntil(() => tokens(phone.messages).includes(''));
    await sleep(100);
    send(phone.client, { type: 'interrupt', utteranceUntilInterrupt: 'Pierwsze', durationUntilInterruptMs: 100 });
    await waitUntil(() => current.writer.turns.some((turn) => turn.timing?.interrupted === true));
    const cut = current.writer.turns.find((turn) => turn.timing?.interrupted === true);
    expect(cut?.timing?.totalMs).toBeGreaterThanOrEqual(90);
    expect(cut?.timing?.totalMs).toBeLessThan(5000);
  });

  it('records an owner line once, and the client receives it once, when the manager speaks it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-calls-relay-'));
    const manager = new CallManager({
      provider: new MockProvider(),
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => '',
      openLive: (record) => relay.open(record),
    });
    const relay = createRelay({
      manager,
      authToken: TOKEN,
      publicBaseUrl: PUBLIC_BASE,
      model: 'haiku',
      startAgent: async () =>
        new FakeAgent(async (input, context) => {
          if (!input.opening) return reply('');
          context.say('Dzień dobry.');
          return reply('Dzień dobry.');
        }),
      silenceMs: 60_000,
      handoverMs: 60_000,
    });
    const server = createServer();
    server.on('upgrade', (request, socket, head) => {
      relay.upgrade(new URL(request.url ?? '/', 'http://127.0.0.1').pathname, request, socket, head);
    });
    let record: CallRecord | undefined;
    let client: WsConnection | undefined;
    try {
      record = await manager.initiate({ to: TO, task: 'umów wizytę', mode: 'fast' });
      manager.setState(record.callId, 'answered');
      const port = await new Promise<number>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
      });
      const { streamSecret: secret } = record;
      client = await connectWebSocket(`ws://127.0.0.1:${port}/voice/relay/${secret}`, { 'X-Twilio-Signature': goodSignature(secret) });
      const messages: Message[] = [];
      client.on('message', (text: string) => {
        messages.push(JSON.parse(text) as Message);
      });
      send(client, setupMessage(record.providerCallId));
      await waitUntil(() => tokens(messages).includes('Dzień dobry.'));
      await manager.speak(record.callId, 'Oddzwoń jutro.');
      await waitUntil(() => tokens(messages).includes('Oddzwoń jutro.'));
      await sleep(50);
      const owner = manager.get(record.callId).transcript.filter((line) => line.who === 'owner');
      expect(owner.map((line) => line.text)).toEqual(['Oddzwoń jutro.']);
      expect(tokens(messages).filter((token) => token === 'Oddzwoń jutro.')).toHaveLength(1);
    } finally {
      client?.close();
      if (record !== undefined) await manager.end(record.callId);
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
