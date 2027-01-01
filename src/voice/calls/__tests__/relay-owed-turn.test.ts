import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { CallRecord, CallState, LiveCall, LiveCallWriter, SpokenLine, TurnTiming } from '../core.js';
import type { FastAgent, FastReply, FastTurn, FastTurnInput } from '../fast-agent.js';
import { createRelay, type Relay } from '../relay.js';
import { twilioSignature } from '../twilio.js';
import { connectWebSocket, type WsConnection } from '../ws.js';

// Local stand-ins: the Twilio side of the relay (a WebSocket client), the claude session (a fake agent) and the manager
// (a writer that keeps records in memory). Phone numbers, call ids and secrets are invented.
const TOKEN = 'relay-owed-test-token';
const PUBLIC_BASE = 'https://relay.example.test';
const SECRET = 'relay-owed-test-secret-0123456789';
const CALL_ID = 'call-relay-owed-1';
const CALL_SID = 'CA-relay-owed-1';
const TO = '+48500000000';

type Message = Record<string, unknown>;
interface TurnContext {
  say(chunk: string): void;
  cancelled(): boolean;
}
type Script = (input: FastTurnInput, context: TurnContext) => Promise<FastReply>;

/** A stand-in for the claude session. Each turn runs the script, which decides what is said and when. */
class FakeAgent implements FastAgent {
  readonly inputs: FastTurnInput[] = [];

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

  onExit(): void {}

  close(): void {}
}

/** A writer that keeps the records in memory. */
class FakeWriter implements LiveCallWriter {
  readonly records = new Map<string, CallRecord>();
  readonly turns: Array<{ callId: string; lines: SpokenLine[]; timing?: TurnTiming }> = [];

  get(callId: string): CallRecord {
    const record = this.records.get(callId);
    if (record === undefined) throw new Error(`unknown call ${callId}`);
    return record;
  }

  list(): CallRecord[] {
    return [...this.records.values()];
  }

  setState(callId: string, state: CallState): CallRecord {
    const next: CallRecord = { ...this.get(callId), state };
    this.records.set(callId, next);
    return next;
  }

  async end(callId: string): Promise<CallRecord> {
    return this.get(callId);
  }

  recordTurn(callId: string, lines: readonly SpokenLine[], timing?: TurnTiming): void {
    this.turns.push({ callId, lines: lines.map((line) => ({ ...line })), timing });
  }

  trimLastLine(): void {
    // The cut line is not checked here: these tests look at what is sent and how many turns start.
  }
}

interface Rig {
  writer: FakeWriter;
  relay: Relay;
  agents: FakeAgent[];
  server: Server;
  port: number;
  lives: LiveCall[];
  clients: WsConnection[];
}

interface Phone {
  live: LiveCall;
  client: WsConnection;
  messages: Message[];
}

/** The callee's question is answered after a pause, unless the turn was cancelled meanwhile. */
const answerLater: Script = async (input, context) => {
  if (input.opening) return reply('');
  await sleep(300);
  if (context.cancelled()) return reply('');
  context.say('Odpowiedź.');
  return reply('Odpowiedź.');
};

function reply(spoken: string): FastReply {
  return { spoken, truncated: false, firstTextMs: 5, totalMs: 10 };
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

async function startRig(script: Script): Promise<Rig> {
  const writer = new FakeWriter();
  const agents: FakeAgent[] = [];
  const relay = createRelay({
    manager: writer,
    authToken: TOKEN,
    publicBaseUrl: PUBLIC_BASE,
    model: 'haiku',
    startAgent: async () => {
      const agent = new FakeAgent(script);
      agents.push(agent);
      return agent;
    },
    silenceMs: 60_000,
    handoverMs: 60_000,
    hangupGraceMs: 400,
    hangupMarginMs: 3_000,
  });
  const server = createServer();
  server.on('upgrade', (request, socket, head) => {
    relay.upgrade(new URL(request.url ?? '/', 'http://127.0.0.1').pathname, request, socket, head);
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  return { writer, relay, agents, server, port, lives: [], clients: [] };
}

function callRecord(): CallRecord {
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
  };
}

/** Opens the call, dials the relay with a good signature and collects what Twilio receives. */
async function connectCall(rig: Rig): Promise<Phone> {
  const record = callRecord();
  rig.writer.records.set(record.callId, record);
  const live = await rig.relay.open(record);
  rig.lives.push(live);
  const client = await connectWebSocket(`ws://127.0.0.1:${rig.port}/voice/relay/${SECRET}`, {
    'X-Twilio-Signature': twilioSignature(TOKEN, `wss://relay.example.test/voice/relay/${SECRET}`, {}),
  });
  rig.clients.push(client);
  const messages: Message[] = [];
  client.on('message', (text: string) => {
    messages.push(JSON.parse(text) as Message);
  });
  return { live, client, messages };
}

function send(client: WsConnection, message: Message): void {
  client.send(JSON.stringify(message));
}

/** Sends setup and waits until the relay has taken it. A quiet agent's empty greeting is recorded at that point. */
async function setUp(rig: Rig, phone: Phone): Promise<void> {
  send(phone.client, setupMessage());
  await waitUntil(() => rig.writer.turns.length > 0);
}

function setupMessage(): Message {
  return {
    type: 'setup',
    sessionId: 'VX-relay-owed-test',
    accountSid: 'AC-relay-owed-test',
    parentCallSid: '',
    callSid: CALL_SID,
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

function speaking(value: 'on' | 'off'): Message {
  return { type: 'info', name: 'agentSpeaking', value };
}

function tokens(messages: Message[]): string[] {
  return messages.filter((message) => message.type === 'text').map((message) => message.token as string);
}

describe('fast call relay: callee words owed after an owner line', () => {
  let rig: Rig | undefined;

  afterEach(async () => {
    const current = rig;
    rig = undefined;
    if (current === undefined) return;
    for (const client of current.clients) client.close();
    for (const live of current.lives) live.close();
    await new Promise<void>((resolve) => current.server.close(() => resolve()));
  });

  it('answers the owed question once, when the owner line has finished', async () => {
    const current = await startRig(answerLater);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);

    // The question starts a turn; the owner line cuts it before it has said anything, so the question is owed.
    send(phone.client, prompt('Ile?'));
    await sleep(50);
    phone.live.say('Chwila.');
    send(phone.client, speaking('on'));
    send(phone.client, speaking('off'));

    await waitUntil(() => tokens(phone.messages).includes('Odpowiedź.'));
    expect(current.agents[0].inputs.map((input) => input.heard)).toEqual([null, 'Ile?', 'Ile?']);
    expect(current.agents[0].inputs[2].ownerLines).toEqual(['Chwila.']);

    // The owner line's speech ends again, and the callee says nothing new: the answer is not sent a second time.
    send(phone.client, speaking('on'));
    send(phone.client, speaking('off'));
    await sleep(200);
    expect(current.agents[0].inputs).toHaveLength(3);
    expect(tokens(phone.messages).filter((token) => token === 'Odpowiedź.')).toHaveLength(1);
  });

  it('answers the owed question once when the owner line ends by the estimate, without an off event', async () => {
    const current = await startRig(answerLater);
    rig = current;
    const phone = await connectCall(current);
    await setUp(current, phone);

    send(phone.client, prompt('Ile?'));
    await sleep(50);
    phone.live.say('Chwila.');
    send(phone.client, speaking('on'));

    await waitUntil(() => tokens(phone.messages).includes('Odpowiedź.'));
    await sleep(200);
    expect(current.agents[0].inputs.map((input) => input.heard)).toEqual([null, 'Ile?', 'Ile?']);
    expect(tokens(phone.messages).filter((token) => token === 'Odpowiedź.')).toHaveLength(1);
  });
});
