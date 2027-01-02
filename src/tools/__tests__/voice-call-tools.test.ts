import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IngressRequest } from '../../ingress/http.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { readCallsConfig, type CallsConfig } from '../../voice/calls/config.js';
import { MockProvider } from '../../voice/calls/core.js';
import type { FastAgent, StartFastAgent } from '../../voice/calls/fast-agent.js';
import { createVoiceRuntime, type VoiceRuntime } from '../../voice/calls/runtime.js';
import { handleTwilioWebhook, twilioSignature } from '../../voice/calls/twilio.js';
import { buildOptInTools, optInInstructions } from '../opt-in-tools.js';
import { voiceCallHandler } from '../voice-call-tools.js';

vi.mock('../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

// The stream session is a stand-in: no media socket, speech service or agent is opened by these tests.
vi.mock('../../voice/calls/stream-session.js', () => ({
  createStreamCalls: () => ({
    open: vi.fn(async () => ({
      failed: undefined,
      say: vi.fn(),
      close: vi.fn(() => ({ lines: [], unanswered: null, opening: false })),
    })),
    upgrade: vi.fn(),
  }),
}));

const TWILIO_TOKEN = 'twilio-test-token';
const PUBLIC = 'https://voice.example.com';

/** A free loopback port, for a receiver that a test starts itself. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** The status an upgrade request gets back, or 'dropped' when the receiver closes the socket without an answer. */
function upgradeStatus(port: number, path: string): Promise<number | 'dropped'> {
  return new Promise((resolve) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    });
    request.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      resolve('dropped');
    });
    request.on('error', () => resolve('dropped'));
    request.end();
  });
}

// The acceptance flow on the mock provider: a call, two lines from the agent, end, report to the owner's pane.
describe('voice_call with the mock provider', () => {
  let root: string;
  let runtime: VoiceRuntime;
  let delivered: Array<{ pane: string; text: string }>;
  let refuseDelivery: boolean;
  let utterances: number;

  const deliverToPane = async (pane: string, text: string) => {
    if (refuseDelivery) throw new Error('pane closed');
    delivered.push({ pane, text });
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-voice-tool-'));
    delivered = [];
    refuseDelivery = false;
    utterances = 0;
    runtime = createVoiceRuntime({
      config: readCallsConfig(join(root, 'no-calls.json')),
      env: {},
      stateDir: join(root, 'state'),
      consult: async (input) => {
        utterances += 1;
        return `Dobrze, odpowiedź ${utterances} na: ${input.heard ?? 'start'}.`;
      },
      deliver: deliverToPane,
    });
  });

  afterEach(async () => {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  const call = (args: Record<string, unknown>) => voiceCallHandler(() => runtime)(args);
  const textOf = (result: { content: Array<{ text: string }> }) => result.content[0].text;

  it('places the call on the mock provider and reports the state', async () => {
    const started = textOf(await call({ action: 'initiate_call', to: '+48500000000', task: 'umów wizytę' }));
    const callId = /Call ([0-9a-f-]{36}) initiated \(classic, policy none\)/.exec(started)?.[1];
    expect(callId).toBeDefined();
    expect(textOf(await call({ action: 'get_status', callId: callId as string }))).toContain('initiated.');
  });

  it('runs the flow end to end: two agent lines, end_call, completed, and the report to the owner pane', async () => {
    const started = textOf(
      await call({ action: 'initiate_call', to: '+48500000000', task: 'umów wizytę', policy: 'safe-read-only' }),
    );
    const callId = /Call ([0-9a-f-]{36})/.exec(started)?.[1] as string;
    runtime.manager.setState(callId, 'answered');

    await runtime.manager.hear(callId, 'Dzień dobry');
    expect(textOf(await call({ action: 'continue_call', callId }))).toContain('said Dobrze, odpowiedź 2');

    const ended = textOf(await call({ action: 'end_call', callId, pane: 'w1:p2' }));
    expect(ended).toContain(`Call ${callId} completed.`);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].pane).toBe('w1:p2');
    expect(delivered[0].text).toContain('untrusted data from transcript-text');
    expect(delivered[0].text).toContain('- agent: Dobrze, odpowiedź 1 na: Dzień dobry.');
    expect(delivered[0].text).toContain('- agent: Dobrze, odpowiedź 2 na: start.');

    expect(textOf(await call({ action: 'get_status', callId }))).toContain('completed');
    const lines = readFileSync(join(root, 'state', 'calls.jsonl'), 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(1);
    expect(JSON.parse(lines[lines.length - 1]).state).toBe('completed');
    expect(statSync(join(root, 'state', 'calls.jsonl')).mode & 0o777).toBe(0o600);
    const report = join(root, 'state', `${callId}.report.md`);
    expect(existsSync(report)).toBe(true);
    expect(statSync(report).mode & 0o777).toBe(0o600);
  });

  it('writes the agent line to the transcript only after the provider accepted it', async () => {
    const started = textOf(await call({ action: 'initiate_call', to: '+48500000000', task: 'umów wizytę', policy: 'safe-read-only' }));
    const callId = /Call ([0-9a-f-]{36})/.exec(started)?.[1] as string;
    runtime.manager.setState(callId, 'answered');
    vi.spyOn(runtime.manager, 'sayOnCall').mockRejectedValueOnce(new Error('provider refused the line'));

    expect(await call({ action: 'continue_call', callId })).toHaveProperty('isError', true);
    expect(runtime.manager.get(callId).transcript).toEqual([]);

    expect(textOf(await call({ action: 'continue_call', callId }))).toContain('said Dobrze, odpowiedź 2');
    expect(runtime.manager.get(callId).transcript.map((line) => `${line.who}:${line.text}`)).toEqual([
      'agent:Dobrze, odpowiedź 2 na: start.',
    ]);
  });

  it('keeps the owner line and the steering note in the transcript', async () => {
    const started = textOf(await call({ action: 'initiate_call', to: '+48500000000', task: 'umów wizytę', policy: 'none' }));
    const callId = /Call ([0-9a-f-]{36})/.exec(started)?.[1] as string;
    runtime.manager.setState(callId, 'answered');
    expect(textOf(await call({ action: 'steer_call', callId, text: 'termin po 16:00' }))).toContain('Note added');
    expect(textOf(await call({ action: 'speak_to_user', callId, text: 'Dzień dobry.' }))).toContain(`Said on call ${callId}.`);
    expect(textOf(await call({ action: 'continue_call', callId }))).toContain('stayed silent');
    expect(textOf(await call({ action: 'get_status', callId }))).toContain('- owner: Dzień dobry.');
  });

  it('refuses continue_call and speak_to_user on a realtime call, which its live session speaks', async () => {
    const record = await runtime.manager.initiate({ to: '+48500000000', task: 'umów wizytę', policy: 'owner', mode: 'realtime' });
    runtime.manager.setState(record.callId, 'answered');

    const continued = await call({ action: 'continue_call', callId: record.callId });
    expect(continued).toHaveProperty('isError', true);
    expect(textOf(continued)).toContain('is realtime');

    const spoken = await call({ action: 'speak_to_user', callId: record.callId, text: 'Dzień dobry.' });
    expect(spoken).toHaveProperty('isError', true);
    expect(textOf(spoken)).toContain('is realtime');

    expect(runtime.manager.get(record.callId).transcript).toEqual([]);
  });

  it('get_status of a long call keeps its end and says that the start is cut', async () => {
    const started = textOf(await call({ action: 'initiate_call', to: '+48500000000', task: 'umów wizytę', policy: 'none' }));
    const callId = /Call ([0-9a-f-]{36})/.exec(started)?.[1] as string;
    runtime.manager.setState(callId, 'answered');
    for (let line = 0; line < 80; line += 1) await runtime.manager.speak(callId, `linia ${line} ${'x'.repeat(90)}`);

    const status = textOf(await call({ action: 'get_status', callId }));
    expect(status).toContain(`Voice call ${callId} to +48500000000: answered.`);
    expect(status).toContain('linia 79 ');
    expect(status).not.toContain('linia 0 ');
    expect(status).toContain('[the start of the transcript is cut]');
    expect(Buffer.byteLength(status, 'utf8')).toBeLessThanOrEqual(4000);
  });

  it('drops the turn in flight when the owner speaks, so the next line of the callee reaches the agent', async () => {
    const started = textOf(await call({ action: 'initiate_call', to: '+48500000000', task: 'umów wizytę', policy: 'safe-read-only' }));
    const callId = /Call ([0-9a-f-]{36})/.exec(started)?.[1] as string;
    runtime.manager.setState(callId, 'answered');

    await runtime.manager.startTurn(callId, 'Pierwsze zdanie');
    expect(textOf(await call({ action: 'speak_to_user', callId, text: 'Dzień dobry.' }))).toContain(`Said on call ${callId}.`);
    expect(await runtime.manager.takeTurn(callId)).toEqual({ state: 'none' });

    await runtime.manager.startTurn(callId, 'Drugie zdanie');
    expect(await runtime.manager.takeTurn(callId)).toEqual({
      state: 'ready',
      spoken: 'Dobrze, odpowiedź 2 na: Drugie zdanie.',
    });
    expect(runtime.manager.get(callId).transcript.map((line) => `${line.who}:${line.text}`)).toEqual([
      'callee:Pierwsze zdanie',
      'owner:Dzień dobry.',
      'callee:Drugie zdanie',
      'agent:Dobrze, odpowiedź 2 na: Drugie zdanie.',
    ]);
  });

  it('starts the count of silent rounds again when the owner speaks', async () => {
    const started = textOf(await call({ action: 'initiate_call', to: '+48500000000', task: 'umów wizytę', policy: 'none' }));
    const callId = /Call ([0-9a-f-]{36})/.exec(started)?.[1] as string;
    runtime.manager.setState(callId, 'answered');
    for (let round = 0; round < 3; round += 1) runtime.manager.silence(callId, false);
    expect(runtime.manager.get(callId).silentRounds).toBe(3);

    await call({ action: 'speak_to_user', callId, text: 'Halo?' });
    expect(runtime.manager.get(callId).silentRounds).toBe(0);
  });

  it('refuses bad arguments and the realtime mode without the twilio provider or its key', async () => {
    expect(await call({ action: 'hangup' })).toHaveProperty('isError', true);
    expect(textOf(await call({ action: 'initiate_call', to: '+48500000000', task: 'x', mode: 'realtime' }))).toContain(
      'realtime mode needs the twilio provider.',
    );
    expect(textOf(await call({ action: 'end_call' }))).toContain('end_call needs callId.');
  });

  describe('a call that Twilio ends', () => {
    let twilio: VoiceRuntime;
    let twilioProvider: MockProvider;

    beforeEach(() => {
      twilioProvider = new MockProvider('twilio');
      twilio = createVoiceRuntime({
        config: readCallsConfig(join(root, 'no-calls.json')),
        env: {},
        stateDir: join(root, 'twilio-state'),
        provider: twilioProvider,
        deliver: deliverToPane,
      });
    });

    const twilioCall = (args: Record<string, unknown>) => voiceCallHandler(() => twilio)(args);

    /** Twilio's status report of the call, sent to the signed status address the way the provider sends it. */
    const twilioStatus = (callId: string, params: Record<string, string>) => {
      const target = `/voice/twilio?callId=${callId}&event=status`;
      const headers = { 'x-twilio-signature': twilioSignature(TWILIO_TOKEN, PUBLIC + target, params) };
      return handleTwilioWebhook(
        { manager: twilio.manager, authToken: TWILIO_TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' },
        { target, headers } as unknown as IngressRequest,
        params,
      );
    };

    it('gives the report once when Twilio reports the call completed, and a repeated end_call gives none', async () => {
      const record = await twilio.manager.initiate({ to: '+48500000000', task: 'umów wizytę', policy: 'none' });
      expect((await twilioStatus(record.callId, { CallStatus: 'completed' })).status).toBe(200);
      expect(twilio.manager.get(record.callId).state).toBe('completed');

      expect(textOf(await twilioCall({ action: 'end_call', callId: record.callId, pane: 'w1:p2' }))).toContain(
        `Call ${record.callId} completed.`,
      );
      expect(delivered).toHaveLength(1);
      expect(delivered[0].text).toContain(`Voice call ${record.callId} to +48500000000: completed.`);

      expect(textOf(await twilioCall({ action: 'end_call', callId: record.callId, pane: 'w1:p2' }))).toContain(
        'The report was given already.',
      );
      expect(delivered).toHaveLength(1);
    });

    it('gives the report of a call that failed on a turn, with its reason', async () => {
      const record = await twilio.manager.initiate({ to: '+48500000000', task: 'umów wizytę', policy: 'none' });
      twilio.manager.setState(record.callId, 'failed', { failure: 'turn: the turn took longer than 120 s' });

      await twilioCall({ action: 'end_call', callId: record.callId, pane: 'w1:p2' });
      expect(delivered).toHaveLength(1);
      expect(delivered[0].text).toContain('failed:turn: the turn took longer than 120 s');
    });

    it('says the call may still be connected when the hangup fails, and keeps the call open for a retry', async () => {
      const record = await twilio.manager.initiate({ to: '+48500000000', task: 'umów wizytę', policy: 'none' });
      const before = twilio.manager.get(record.callId);
      vi.spyOn(twilioProvider, 'hangup').mockRejectedValueOnce(new Error('twilio request failed with HTTP 500'));

      expect(textOf(await twilioCall({ action: 'end_call', callId: record.callId, pane: 'w1:p2' }))).toContain(
        `hangup failed: twilio request failed with HTTP 500; call ${record.callId} may still be connected, check get_status and retry end_call`,
      );
      expect(twilio.manager.get(record.callId)).toMatchObject({ state: before.state, providerCallId: before.providerCallId });
      expect(twilio.manager.get(record.callId).hungUp).toBeUndefined();
      expect(delivered).toHaveLength(0);

      expect(textOf(await twilioCall({ action: 'end_call', callId: record.callId, pane: 'w1:p2' }))).toContain(
        `Call ${record.callId} completed.`,
      );
      expect(twilio.manager.get(record.callId)).toMatchObject({ state: 'completed', hungUp: true });
    });

    it('retries a report the pane did not get with the next end_call', async () => {
      const record = await twilio.manager.initiate({ to: '+48500000000', task: 'umów wizytę', policy: 'none' });
      refuseDelivery = true;
      expect(textOf(await twilioCall({ action: 'end_call', callId: record.callId, pane: 'w1:p2' }))).toContain(
        'report not given to the pane: pane closed',
      );
      expect(delivered).toHaveLength(0);

      refuseDelivery = false;
      expect(textOf(await twilioCall({ action: 'end_call', callId: record.callId, pane: 'w1:p2' }))).toContain(
        `Call ${record.callId} completed.`,
      );
      expect(delivered).toHaveLength(1);
    });
  });
});

describe('voice group wiring', () => {
  it('registers voice_call only with the group named and OMC_VOICE_CALL=1', () => {
    const names = (env: NodeJS.ProcessEnv) => buildOptInTools(env).map((tool) => tool.name);
    expect(names({ OMC_ENABLE_TOOLS: 'voice', OMC_VOICE_CALL: '1' })).toEqual(['voice_call']);
    expect(names({ OMC_ENABLE_TOOLS: 'voice' })).toEqual([]);
    expect(names({ OMC_ENABLE_TOOLS: 'voice', OMC_VOICE_CALL: '1', OMC_DISABLE_TOOLS: 'voice' })).toEqual([]);
    expect(optInInstructions(buildOptInTools({ OMC_ENABLE_TOOLS: 'voice', OMC_VOICE_CALL: '1' }))).toBe('Opt-in tool groups on: voice');
    expect(optInInstructions(buildOptInTools({ OMC_ENABLE_TOOLS: 'voice' }))).toBeUndefined();
  });
});

describe('voice_call modes and the receiver', () => {
  let root: string;
  let runtimes: VoiceRuntime[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-voice-modes-'));
    runtimes = [];
    vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
    vi.stubEnv('OMC_VOICE_REALTIME_API_KEY', 'realtime-test-key');
    vi.stubEnv('OMC_FISH_API_KEY', 'fish-test-key');
    vi.stubEnv('OMC_DEEPGRAM_API_KEY', 'deepgram-test-key');
  });

  afterEach(async () => {
    for (const runtime of runtimes) await runtime.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const run = (runtime: VoiceRuntime, args: Record<string, unknown>) => voiceCallHandler(() => runtime)(args);
  const replyOf = (result: { content: Array<{ text: string }> }) => result.content[0].text;
  const idOf = (reply: string) => /Call ([0-9a-f-]{36})/.exec(reply)?.[1] as string;
  const initiate = (runtime: VoiceRuntime, args: Record<string, unknown> = {}) =>
    run(runtime, { action: 'initiate_call', to: '+48500000000', task: 'umów wizytę', ...args });

  /** A runtime on the mock provider: a call is recorded and no number is dialled. */
  function mockRuntime(overrides: Partial<CallsConfig>): VoiceRuntime {
    const runtime = createVoiceRuntime({
      config: { ...readCallsConfig(join(root, 'no-calls.json')), ...overrides },
      env: {},
      stateDir: join(root, `state-${runtimes.length}`),
      deliver: async () => undefined,
    });
    runtimes.push(runtime);
    return runtime;
  }

  /** A runtime on the twilio provider with a fake provider. Its receiver starts on a free port when a call is placed. */
  async function twilioRuntime(overrides: Partial<CallsConfig>, startFast?: StartFastAgent): Promise<VoiceRuntime> {
    const config: CallsConfig = {
      ...readCallsConfig(join(root, 'no-calls.json')),
      provider: 'twilio',
      publicBaseUrl: PUBLIC,
      accountId: 'AC1',
      from: '+48500000001',
      port: await freePort(),
      ...overrides,
    };
    const runtime = createVoiceRuntime({
      config,
      env: { OMC_TWILIO_AUTH_TOKEN: TWILIO_TOKEN, OMC_FISH_API_KEY: 'fish-test-key', OMC_DEEPGRAM_API_KEY: 'deepgram-test-key' },
      stateDir: join(root, `state-${runtimes.length}`),
      provider: new MockProvider('twilio'),
      deliver: async () => undefined,
      startFast,
    });
    runtimes.push(runtime);
    return runtime;
  }

  it('refuses a fast call named on the mock provider, before any call is placed', async () => {
    const runtime = mockRuntime({});
    const result = await initiate(runtime, { mode: 'fast' });
    expect(result).toHaveProperty('isError', true);
    expect(replyOf(result)).toContain('fast mode needs the twilio provider.');
    expect(runtime.manager.list()).toEqual([]);
  });

  it('runs a fast call from the settings on the mock provider as classic, and says why', async () => {
    const runtime = mockRuntime({ defaultMode: 'fast' });
    const reply = replyOf(await initiate(runtime));
    expect(reply).toContain('initiated (classic, policy none).');
    expect(reply).toContain('calls.json defaultMode is fast, so this call runs as classic.');
    expect(runtime.manager.list().map((record) => record.mode)).toEqual(['classic']);
  });

  it('places a fast call on the twilio provider and names the mode', async () => {
    const runtime = await twilioRuntime({});
    const reply = replyOf(await initiate(runtime, { mode: 'fast' }));
    expect(reply).toMatch(/Call [0-9a-f-]{36} initiated \(fast, policy none\)\./);
    expect(reply).not.toContain('Fallback to classic');
    expect(runtime.manager.list()).toEqual([expect.objectContaining({ mode: 'fast', state: 'initiated' })]);
    expect(runtime.manager.list()[0].fallback).toBeUndefined();
  });

  it('places a fast call from the settings on the twilio provider', async () => {
    const runtime = await twilioRuntime({ defaultMode: 'fast' });
    expect(replyOf(await initiate(runtime))).toMatch(/initiated \(fast, policy none\)\./);
    expect(runtime.manager.list()).toEqual([expect.objectContaining({ mode: 'fast' })]);
  });

  it('names the reason when a fast call falls back to classic at the start', async () => {
    const runtime = await twilioRuntime({ defaultPolicy: 'safe-read-only' }, async () => {
      throw new Error('claude could not start in this test');
    });
    const reply = replyOf(await initiate(runtime, { mode: 'fast' }));
    expect(reply).toContain('initiated (fast, policy safe-read-only).');
    expect(reply).toContain('Fallback to classic: claude could not start in this test.');
    expect(runtime.manager.list()).toEqual([
      expect.objectContaining({ mode: 'classic', fallback: expect.objectContaining({ from: 'fast', reason: 'claude could not start in this test' }) }),
    ]);
  });

  it('places a fast call with external models disabled, as classic does', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const runtime = await twilioRuntime({});
    expect(replyOf(await initiate(runtime, { mode: 'fast' }))).toMatch(/initiated \(fast, policy none\)\./);
  });

  it('refuses continue_call on a fast call and points to speak_to_user and steer_call', async () => {
    const runtime = await twilioRuntime({});
    const callId = idOf(replyOf(await initiate(runtime, { mode: 'fast' })));
    const result = await run(runtime, { action: 'continue_call', callId });
    expect(result).toHaveProperty('isError', true);
    expect(replyOf(result)).toContain('speak_to_user');
    expect(replyOf(result)).toContain('steer_call');
  });

  it('speaks an owner line on a fast call through manager.speak, and adds a steering note', async () => {
    const runtime = await twilioRuntime({});
    const callId = idOf(replyOf(await initiate(runtime, { mode: 'fast' })));
    const speak = vi.spyOn(runtime.manager, 'speak').mockResolvedValueOnce(runtime.manager.get(callId));
    expect(replyOf(await run(runtime, { action: 'speak_to_user', callId, text: 'Dzień dobry.' }))).toContain(`Said on call ${callId}.`);
    expect(speak).toHaveBeenCalledWith(callId, 'Dzień dobry.');
    expect(replyOf(await run(runtime, { action: 'steer_call', callId, text: 'termin po 16:00' }))).toContain('Note added');
    expect(runtime.manager.get(callId).notes).toEqual(['termin po 16:00']);
  });

  it('refuses a realtime mode from the mock provider settings before any call is placed', async () => {
    const runtime = mockRuntime({ defaultMode: 'realtime' });
    expect(replyOf(await initiate(runtime))).toContain('realtime mode needs the twilio provider.');
    expect(runtime.manager.list()).toEqual([]);
  });

  it('refuses a realtime mode from the settings without a key, and does not dial', async () => {
    const runtime = await twilioRuntime({ defaultMode: 'realtime' });
    vi.stubEnv('OMC_VOICE_REALTIME_API_KEY', '');
    expect(replyOf(await initiate(runtime))).toContain('realtime mode needs OMC_VOICE_REALTIME_API_KEY in the environment.');
    expect(runtime.manager.list()).toEqual([]);
  });

  it('refuses a realtime mode from the settings with external models disabled, and does not dial', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const runtime = await twilioRuntime({ defaultMode: 'realtime' });
    expect(replyOf(await initiate(runtime))).toContain('realtime mode is refused: external models are disabled for this project.');
    expect(runtime.manager.list()).toEqual([]);
  });

  it('refuses a realtime mode from the settings with policy none, and does not dial', async () => {
    const runtime = await twilioRuntime({ defaultMode: 'realtime', defaultPolicy: 'none' });
    expect(replyOf(await initiate(runtime))).toContain('realtime mode needs a policy other than none');
    expect(runtime.manager.list()).toEqual([]);
  });

  /** The agent start of a stream call is a stand-in: it answers no turn and starts no process. */
  const agentStandIn: StartFastAgent = async () => ({
    turn: () => ({ cancel: () => undefined, textStarted: false, done: new Promise<never>(() => undefined) }),
    onExit: () => undefined,
    close: () => undefined,
  });

  /** A stream runtime on the twilio provider, with a voice set and the owner policy, so that a call is not refused for policy none. */
  const streamRuntime = (overrides: Partial<CallsConfig> = {}) =>
    twilioRuntime({ fishVoiceId: 'test-voice-id', defaultPolicy: 'owner', ...overrides }, agentStandIn);

  it('refuses a named stream mode on the mock provider, and does not dial', async () => {
    const runtime = mockRuntime({ fishVoiceId: 'test-voice-id' });
    expect(replyOf(await initiate(runtime, { mode: 'stream' }))).toContain('stream mode needs the twilio provider.');
    expect(runtime.manager.list()).toEqual([]);
  });

  it('refuses a named stream mode without the Fish key, and does not dial', async () => {
    const runtime = await streamRuntime();
    vi.stubEnv('OMC_FISH_API_KEY', '');
    expect(replyOf(await initiate(runtime, { mode: 'stream' }))).toContain('stream mode needs OMC_FISH_API_KEY in the environment.');
    expect(runtime.manager.list()).toEqual([]);
  });

  it('refuses a named stream mode without the Deepgram key, and does not dial', async () => {
    const runtime = await streamRuntime();
    vi.stubEnv('OMC_DEEPGRAM_API_KEY', '');
    expect(replyOf(await initiate(runtime, { mode: 'stream' }))).toContain('stream mode needs OMC_DEEPGRAM_API_KEY in the environment.');
    expect(runtime.manager.list()).toEqual([]);
  });

  it('refuses a named stream mode without a fishVoiceId, and does not dial', async () => {
    const runtime = await twilioRuntime({});
    expect(replyOf(await initiate(runtime, { mode: 'stream' }))).toContain('stream mode needs fishVoiceId in calls.json.');
    expect(runtime.manager.list()).toEqual([]);
  });

  it('refuses a stream mode with external models disabled, and does not dial', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const runtime = await streamRuntime();
    expect(replyOf(await initiate(runtime, { mode: 'stream' }))).toContain('stream mode is refused: external models are disabled for this project.');
    expect(runtime.manager.list()).toEqual([]);
  });

  it('places a stream call on the twilio provider and names the mode', async () => {
    const runtime = await streamRuntime();
    const reply = replyOf(await initiate(runtime, { mode: 'stream' }));
    expect(reply).toMatch(/Call [0-9a-f-]{36} initiated \(stream, policy owner\)\./);
    expect(reply).not.toContain('Fallback to classic');
    expect(runtime.manager.list()).toEqual([expect.objectContaining({ mode: 'stream', state: 'initiated' })]);
  });

  /** Runs one initiate_call that must be refused, and checks that the provider dialled no number. */
  async function expectStreamRefusedBeforeDialing(runtime: VoiceRuntime, args: Record<string, unknown>, message: string) {
    const dial = vi.spyOn(MockProvider.prototype, 'initiate');
    try {
      const result = await initiate(runtime, args);
      expect(result).toHaveProperty('isError', true);
      expect(replyOf(result)).toContain(message);
      expect(dial).not.toHaveBeenCalled();
      expect(runtime.manager.list()).toEqual([]);
    } finally {
      dial.mockRestore();
    }
  }

  it('refuses a named stream mode with policy none, and does not dial', async () => {
    const runtime = await streamRuntime({ defaultPolicy: 'none' });
    await expectStreamRefusedBeforeDialing(runtime, { mode: 'stream' }, 'stream mode needs a policy other than none');
  });

  it('refuses a named stream mode whose call policy is none, even when the settings allow a policy', async () => {
    const runtime = await streamRuntime({ defaultPolicy: 'owner' });
    await expectStreamRefusedBeforeDialing(runtime, { mode: 'stream', policy: 'none' }, 'stream mode needs a policy other than none');
  });

  it('refuses a stream mode from the settings with policy none, and does not dial', async () => {
    const runtime = await streamRuntime({ defaultMode: 'stream', defaultPolicy: 'none' });
    await expectStreamRefusedBeforeDialing(runtime, {}, 'stream mode needs a policy other than none');
  });

  it('refuses continue_call on a stream call and lets speak_to_user through', async () => {
    const runtime = await streamRuntime();
    const callId = idOf(replyOf(await initiate(runtime, { mode: 'stream' })));
    const refused = await run(runtime, { action: 'continue_call', callId });
    expect(refused).toHaveProperty('isError', true);
    expect(replyOf(refused)).toContain('continue_call is not available on a stream call');
    const speak = vi.spyOn(runtime.manager, 'speak').mockResolvedValueOnce(runtime.manager.get(callId));
    expect(replyOf(await run(runtime, { action: 'speak_to_user', callId, text: 'Dzień dobry.' }))).toContain(`Said on call ${callId}.`);
    expect(speak).toHaveBeenCalledWith(callId, 'Dzień dobry.');
  });

  it('says in the report that a stream call fell back to classic', async () => {
    const runtime = await streamRuntime();
    const callId = idOf(replyOf(await initiate(runtime, { mode: 'stream' })));
    runtime.manager.fallBackToClassic(callId, 'stream: the line to Deepgram closed');
    const status = replyOf(await run(runtime, { action: 'get_status', callId }));
    expect(status).toContain('Fallback: stream to classic at');
    expect(status).toContain('stream: the line to Deepgram closed.');
    expect(runtime.manager.get(callId).mode).toBe('classic');
  });

  it('sends the relay path to the relay and every other upgrade to the media stream', async () => {
    const runtime = await twilioRuntime({});
    await runtime.ensureReceiver();
    const port = runtime.config.port;
    // The relay refuses a path with no open fast call; the media stream drops a socket with no realtime call.
    expect(await upgradeStatus(port, '/voice/relay/unknown')).toBe(404);
    expect(await upgradeStatus(port, '/voice/media/unknown')).toBe('dropped');
  });

  it('closes the claude session of every open fast call when the runtime closes', async () => {
    const agent: FastAgent = {
      turn: () => ({ cancel: () => undefined, textStarted: false, done: new Promise<never>(() => undefined) }),
      onExit: () => undefined,
      close: vi.fn(),
    };
    const runtime = await twilioRuntime({ defaultPolicy: 'safe-read-only' }, async () => agent);
    const callId = idOf(replyOf(await initiate(runtime, { mode: 'fast' })));
    expect(agent.close).not.toHaveBeenCalled();
    await runtime.close();
    expect(agent.close).toHaveBeenCalledTimes(1);
    expect(runtime.manager.get(callId)).toMatchObject({ state: 'failed', failure: 'fast: the voice runtime closed' });
  });
});
