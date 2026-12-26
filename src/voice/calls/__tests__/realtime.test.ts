import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CallManager, CallStore, MockProvider, type CallRecord } from '../core.js';
import { mediaUpgradeHandler, sessionStartEvent } from '../realtime.js';
import { acceptWebSocket, connectWebSocket, type WsConnection } from '../ws.js';

// Local stand-ins: the live voice session (the model) and the Twilio side of the media stream.
interface Rig {
  manager: CallManager;
  modelMessages: Array<Record<string, unknown>>;
  modelAuthorization: string[];
  twilioMessages: Array<Record<string, unknown>>;
  modelSend(event: Record<string, unknown>): void;
  twilioSend(event: Record<string, unknown>): void;
  start(record: CallRecord): Promise<void>;
  hangUpTwilio(): void;
  modelClosed(): boolean;
  close(): Promise<void>;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
}

async function waitUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!check()) throw new Error('condition not reached');
}

/** `gate`, when given, holds the session connection until it resolves, so a test can end the media stream while the session connects. */
function gatedConnect(gate: Promise<void>) {
  return async (url: string, headers: Record<string, string>): Promise<WsConnection> => {
    await gate;
    return connectWebSocket(url, headers);
  };
}

async function startRig(root: string, consult: (question: string) => Promise<string>, gate?: Promise<void>): Promise<Rig> {
  const modelMessages: Array<Record<string, unknown>> = [];
  const modelAuthorization: string[] = [];
  const twilioMessages: Array<Record<string, unknown>> = [];
  let modelSide: WsConnection | undefined;
  let twilioSide: WsConnection | undefined;
  let modelClosed = false;

  const modelServer = createServer();
  modelServer.on('upgrade', (request, socket, head) => {
    modelAuthorization.push(String(request.headers.authorization));
    modelSide = acceptWebSocket(request, socket, head);
    modelSide?.on('close', () => {
      modelClosed = true;
    });
    modelSide?.on('message', (text: string) => {
      const event = JSON.parse(text) as Record<string, unknown>;
      modelMessages.push(event);
      if (event.type === 'session.start') modelSide?.send(JSON.stringify({ type: 'session.started', session: { id: 's1' } }));
    });
  });
  const modelPort = await listen(modelServer);

  const manager = new CallManager({
    provider: new MockProvider(),
    store: new CallStore(join(root, 'calls.jsonl')),
    defaultPolicy: 'safe-read-only',
    staleCallReaperSeconds: 600,
    consult: async (input) => consult(input.heard ?? ''),
  });

  const mediaServer = createServer();
  const mediaHandler = mediaUpgradeHandler({
    manager,
    settings: {
      apiKey: 'test-key',
      model: 'gpt-live-1.2',
      consultModel: 'gpt-6-luna',
      url: `ws://127.0.0.1:${modelPort}/v1/live/sessions`,
      ...(gate === undefined ? {} : { connect: gatedConnect(gate) }),
    },
  });
  mediaServer.on('upgrade', (request, socket, head) => {
    mediaHandler(new URL(request.url ?? '/', 'http://127.0.0.1').pathname, request, socket, head);
  });
  const mediaPort = await listen(mediaServer);

  return {
    manager,
    modelMessages,
    modelAuthorization,
    twilioMessages,
    modelSend(event) {
      modelSide?.send(JSON.stringify(event));
    },
    twilioSend(event) {
      twilioSide?.send(JSON.stringify(event));
    },
    hangUpTwilio() {
      twilioSide?.close();
    },
    modelClosed() {
      return modelClosed;
    },
    async start(record) {
      twilioSide = await connectWebSocket(`ws://127.0.0.1:${mediaPort}/voice/media/${record.streamSecret}`);
      twilioSide.on('message', (text: string) => twilioMessages.push(JSON.parse(text) as Record<string, unknown>));
      twilioSide.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
      twilioSide.send(JSON.stringify({ event: 'start', start: { streamSid: 'MZ1', callSid: 'CA1' } }));
    },
    async close() {
      twilioSide?.close();
      await new Promise<void>((resolve) => mediaServer.close(() => resolve()));
      await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    },
  };
}

describe('realtime voice bridge', () => {
  let root: string;
  let rig: Rig | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-realtime-'));
  });

  afterEach(async () => {
    await rig?.close();
    rig = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('builds the session start with the task, the audio format and the consult tool only when the policy allows it', () => {
    const base = { task: 'umów wizytę', policy: 'safe-read-only', mode: 'realtime' } as CallRecord;
    const settings = { apiKey: 'k', model: 'gpt-live-1.2', consultModel: 'gpt-6-luna' };
    const event = sessionStartEvent(base, settings) as { session: { instructions: string; audio: unknown; delegation: { responses: { tools: unknown[] } } } };
    expect(event.session.instructions).toContain('Task: umów wizytę');
    expect(event.session.audio).toEqual({ format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'marin' } });
    expect(event.session.delegation.responses.tools).toHaveLength(1);
    const quiet = sessionStartEvent({ ...base, policy: 'none' } as CallRecord, settings) as { session: { delegation: { responses: { tools: unknown[] } } } };
    expect(quiet.session.delegation.responses.tools).toEqual([]);
  });

  it('bridges the media stream both ways, consults the agent, and closes the session on stop', async () => {
    rig = await startRig(root, async (question) => `odpowiedź na: ${question}`);
    const record = await rig.manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'realtime', policy: 'safe-read-only' });
    await rig.start(record);

    await waitUntil(() => rig?.modelMessages.some((event) => event.type === 'session.start') ?? false);
    const start = rig.modelMessages.find((event) => event.type === 'session.start') as { session: { instructions: string } };
    expect(start.session.instructions).toContain('umów wizytę');
    expect(rig.modelAuthorization[0]).toBe('Bearer test-key');
    await waitUntil(() => rig?.manager.get(record.callId).state === 'answered');

    // Twilio sends 160 mu-law samples (20 ms at 8 kHz). The model gets 480 samples at 24 kHz, two bytes each.
    rig.twilioSend({ event: 'media', media: { payload: Buffer.alloc(160, 0xff).toString('base64') } });
    await waitUntil(() => rig?.modelMessages.some((event) => event.type === 'session.input_audio.append') ?? false);
    const append = rig.modelMessages.find((event) => event.type === 'session.input_audio.append') as { audio: string };
    expect(Buffer.from(append.audio, 'base64')).toHaveLength(960);

    rig.modelSend({ type: 'session.output_audio.delta', delta: Buffer.alloc(480 * 2).toString('base64') });
    await waitUntil(() => rig?.twilioMessages.some((event) => event.event === 'media') ?? false);
    const media = rig.twilioMessages.find((event) => event.event === 'media') as { streamSid: string; media: { payload: string } };
    expect(media.streamSid).toBe('MZ1');
    expect(Buffer.from(media.media.payload, 'base64')).toHaveLength(160);

    rig.modelSend({
      type: 'response.event',
      event_id: 'e1',
      delegation_id: 'd1',
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', name: 'agent_consult', call_id: 'call_1', arguments: '{"question":"Ile?"}' },
      },
    });
    await waitUntil(() => rig?.modelMessages.some((event) => event.type === 'response.item.create') ?? false);
    const result = rig.modelMessages.find((event) => event.type === 'response.item.create') as { item: { call_id: string; output: string } };
    expect(result.item.call_id).toBe('call_1');
    expect(JSON.parse(result.item.output)).toEqual({ answer: 'odpowiedź na: Ile?' });

    rig.twilioSend({ event: 'stop', streamSid: 'MZ1' });
    await waitUntil(() => rig?.modelMessages.some((event) => event.type === 'session.close') ?? false);
    await waitUntil(() => rig?.manager.get(record.callId).state === 'completed');
  });

  it('refuses the media stream of a realtime call with policy none, so no session opens', async () => {
    rig = await startRig(root, async () => 'nie powinno się pojawić');
    const record = await rig.manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'realtime', policy: 'none' });
    await expect(rig.start(record)).rejects.toThrow();
    expect(rig.modelMessages).toEqual([]);
    expect(rig.manager.get(record.callId).state).toBe('initiated');
  });

  it('a consult that throws gives the session an error output, and the call goes on', async () => {
    rig = await startRig(root, async () => {
      throw new Error('model unavailable');
    });
    const record = await rig.manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'realtime', policy: 'safe-read-only' });
    await rig.start(record);
    // The session socket exists once the model has received session.start; only then can the test send from the model side.
    await waitUntil(() => rig?.modelMessages.some((event) => event.type === 'session.start') ?? false);
    await waitUntil(() => rig?.manager.get(record.callId).state === 'answered');
    rig.modelSend({
      type: 'response.event',
      event_id: 'e2',
      delegation_id: 'd2',
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', name: 'agent_consult', call_id: 'call_2', arguments: '{"question":"Ile?"}' },
      },
    });
    // The session gets the error as the tool output and is asked to answer: the second response.create comes after that.
    await waitUntil(() => (rig?.modelMessages.filter((event) => event.type === 'response.create').length ?? 0) >= 2);
    const result = rig.modelMessages.find((event) => event.type === 'response.item.create') as { item: { call_id: string; output: string } };
    expect(result.item.call_id).toBe('call_2');
    expect(JSON.parse(result.item.output)).toEqual({ error: 'model unavailable' });
    expect(rig.manager.get(record.callId).state).toBe('answered');
  });

  it('refuses agent_consult when the call policy is none', async () => {
    rig = await startRig(root, async () => 'nie powinno się pojawić');
    const record = await rig.manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'realtime', policy: 'none' });
    await expect(rig.manager.consult(record.callId, 'Ile?')).rejects.toThrow('agent_consult is refused: the call policy is none');
  });

  it('closes the session that finishes connecting after the media stream has ended', async () => {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    rig = await startRig(root, async () => 'x', gate);
    const record = await rig.manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'realtime', policy: 'safe-read-only' });
    await rig.start(record);
    rig.hangUpTwilio();
    await waitUntil(() => rig?.manager.get(record.callId).state === 'completed');
    openGate();
    await waitUntil(() => rig?.modelClosed() ?? false);
    expect(rig.modelMessages.some((event) => event.type === 'session.start')).toBe(false);
  });

  it('keeps the session silent when the policy is none: no turn is asked for and no audio goes either way', async () => {
    rig = await startRig(root, async () => 'nie powinno się pojawić');
    const record = await rig.manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'realtime', policy: 'none' });
    await rig.start(record);
    await waitUntil(() => rig?.modelMessages.some((event) => event.type === 'session.start') ?? false);

    rig.twilioSend({ event: 'media', media: { payload: Buffer.alloc(160, 0xff).toString('base64') } });
    rig.modelSend({ type: 'session.output_audio.delta', delta: Buffer.alloc(480 * 2).toString('base64') });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(rig.modelMessages.map((event) => event.type)).toEqual(['session.start']);
    expect(rig.twilioMessages.filter((event) => event.event === 'media')).toEqual([]);
  });

  it('closes the media socket for a path with no open realtime call', async () => {
    rig = await startRig(root, async () => 'x');
    const record = await rig.manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'classic' });
    await expect(rig.start({ ...record, streamSecret: 'unknown' })).rejects.toThrow();
  });
});
