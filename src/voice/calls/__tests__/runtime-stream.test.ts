import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallsConfig } from '../config.js';
import { MockProvider, formatCallReport, type ConsultInput } from '../core.js';
import type { FastAgent, StartFastAgent } from '../fast-agent.js';
import type { RelayDeps } from '../relay.js';
import type { StreamDeps } from '../stream-session.js';
import { createVoiceRuntime } from '../runtime.js';
import { RELAY_PATH_PREFIX, STREAM_PATH_PREFIX } from '../twilio.js';

const mocks = vi.hoisted(() => ({
  relayOpen: vi.fn(),
  relayUpgrade: vi.fn(),
  streamOpen: vi.fn(),
  streamUpgrade: vi.fn(),
  streamDeps: { current: undefined as StreamDeps | undefined },
  relayDeps: { current: undefined as RelayDeps | undefined },
  mediaUpgrade: vi.fn(),
  startIngress: vi.fn(),
  openFishSocket: vi.fn(),
  openMouth: vi.fn(),
  fluxEars: vi.fn(),
}));

vi.mock('../relay.js', () => ({
  createRelay: (deps: RelayDeps) => {
    mocks.relayDeps.current = deps;
    return { open: mocks.relayOpen, upgrade: mocks.relayUpgrade };
  },
}));
vi.mock('../stream-session.js', () => ({
  createStreamCalls: (deps: StreamDeps) => {
    mocks.streamDeps.current = deps;
    return { open: mocks.streamOpen, upgrade: mocks.streamUpgrade };
  },
}));
vi.mock('../realtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../realtime.js')>()),
  mediaUpgradeHandler: () => mocks.mediaUpgrade,
}));
vi.mock('../../../ingress/http.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../ingress/http.js')>()),
  startIngress: mocks.startIngress,
}));
vi.mock('../fish-wire.js', () => ({ openFishSocket: mocks.openFishSocket }));
vi.mock('../fish-speech.js', () => ({ openMouth: mocks.openMouth }));
vi.mock('../flux-ears.js', () => ({ fluxEars: mocks.fluxEars }));

const TO = '+48500000000';
const TASK = 'umów wizytę';
const FISH_KEY = 'fish-test-key';
const DEEPGRAM_KEY = 'deepgram-test-key';

function config(overrides: Partial<CallsConfig> = {}): CallsConfig {
  return {
    provider: 'twilio',
    port: 8787,
    language: 'pl-PL',
    from: '+48500000001',
    accountId: 'AC-test',
    publicBaseUrl: 'https://voice.example.test',
    defaultPolicy: 'owner',
    defaultMode: 'classic',
    fastModel: 'haiku',
    staleCallReaperSeconds: 600,
    realtimeModel: 'realtime-test',
    consultModel: 'consult-test',
    fishModel: 's3-pro',
    fishVoiceId: 'voice-test',
    ...overrides,
  };
}

function fullEnv(): NodeJS.ProcessEnv {
  return { OMC_TWILIO_AUTH_TOKEN: 'twilio-test-token', OMC_FISH_API_KEY: FISH_KEY, OMC_DEEPGRAM_API_KEY: DEEPGRAM_KEY };
}

function liveCall() {
  return { failed: undefined, say: vi.fn(), close: vi.fn(() => ({ lines: [], unanswered: null, opening: false })) };
}

const agentStub: FastAgent = {
  turn: () => {
    throw new Error('the stub agent takes no turns');
  },
  onExit: () => undefined,
  close: () => undefined,
};

let root: string;
let provider: MockProvider;
let savedPath: string | undefined;

function runtimeFor(
  cfg: CallsConfig,
  env: NodeJS.ProcessEnv,
  startFast?: StartFastAgent,
  consult: (input: ConsultInput) => Promise<string> = async () => 'ok',
) {
  return createVoiceRuntime({
    config: cfg,
    env,
    provider,
    stateDir: join(root, 'state'),
    consult,
    deliver: async () => undefined,
    startFast,
  });
}

/** Puts an executable claude on the PATH, so that a call start with an unreadable instructions file is not refused for lack of claude. */
function claudeOnPath(): void {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude'), '');
  chmodSync(join(bin, 'claude'), 0o755);
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
}

describe('stream calls in the voice runtime', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-runtime-stream-'));
    savedPath = process.env.PATH;
    provider = new MockProvider('twilio');
    vi.clearAllMocks();
    mocks.relayOpen.mockImplementation(async () => liveCall());
    mocks.streamOpen.mockImplementation(async () => liveCall());
    mocks.openFishSocket.mockReturnValue(vi.fn());
    mocks.openMouth.mockResolvedValue({ speak: vi.fn(), close: vi.fn() });
    mocks.fluxEars.mockReturnValue(vi.fn(async () => ({})));
    mocks.startIngress.mockResolvedValue({ close: async () => undefined });
  });

  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    rmSync(root, { recursive: true, force: true });
  });

  it('opens the stream session for a stream call, and the relay for a fast call', async () => {
    const runtime = runtimeFor(config(), fullEnv());
    const record = await runtime.manager.initiate({ to: TO, task: TASK, mode: 'stream' });
    expect(record).toMatchObject({ mode: 'stream', state: 'initiated' });
    expect(mocks.streamOpen).toHaveBeenCalledTimes(1);
    expect(mocks.relayOpen).not.toHaveBeenCalled();

    await runtime.manager.initiate({ to: TO, task: TASK, mode: 'fast' });
    expect(mocks.relayOpen).toHaveBeenCalledTimes(1);
    expect(mocks.streamOpen).toHaveBeenCalledTimes(1);
  });

  it('gives the provider the 660 s time limit for a stream call only', async () => {
    const initiate = vi.spyOn(provider, 'initiate');
    const runtime = runtimeFor(config(), fullEnv());
    await runtime.manager.initiate({ to: TO, task: TASK, mode: 'stream' });
    await runtime.manager.initiate({ to: TO, task: TASK, mode: 'fast' });
    expect(initiate.mock.calls[0][0]).toMatchObject({ timeLimitSeconds: 660 });
    expect(initiate.mock.calls[1][0]).not.toHaveProperty('timeLimitSeconds');
  });

  it.each([
    ['OMC_FISH_API_KEY', { OMC_DEEPGRAM_API_KEY: DEEPGRAM_KEY }],
    ['OMC_DEEPGRAM_API_KEY', { OMC_FISH_API_KEY: FISH_KEY }],
  ])('falls back to classic when %s is missing, names the variable and never its value', async (name, keys) => {
    const runtime = runtimeFor(config(), { OMC_TWILIO_AUTH_TOKEN: 'twilio-test-token', ...keys });
    const record = await runtime.manager.initiate({ to: TO, task: TASK, mode: 'stream' });
    expect(record).toMatchObject({ mode: 'classic', fallback: { from: 'stream' } });
    expect(record.fallback?.reason).toMatch(/^stream: /);
    expect(record.fallback?.reason).toContain(name);
    expect(record.fallback?.reason).not.toContain(Object.values(keys)[0]);
    expect(readFileSync(join(root, 'state', 'calls.jsonl'), 'utf8')).not.toContain(Object.values(keys)[0]);
    expect(mocks.streamOpen).not.toHaveBeenCalled();
  });

  it('falls back to classic when fishVoiceId is not set, and names the setting', async () => {
    const record = await runtimeFor(config({ fishVoiceId: undefined }), fullEnv()).manager.initiate({ to: TO, task: TASK, mode: 'stream' });
    expect(record).toMatchObject({ mode: 'classic', fallback: { from: 'stream' } });
    expect(record.fallback?.reason).toContain('fishVoiceId');
    expect(mocks.streamOpen).not.toHaveBeenCalled();
  });

  it('starts without the stream keys, and reads them when a stream call opens', async () => {
    const env: NodeJS.ProcessEnv = { OMC_TWILIO_AUTH_TOKEN: 'twilio-test-token' };
    const runtime = runtimeFor(config(), env);
    expect((await runtime.manager.initiate({ to: TO, task: TASK, mode: 'fast' })).mode).toBe('fast');
    Object.assign(env, fullEnv());
    expect((await runtime.manager.initiate({ to: TO, task: TASK, mode: 'stream' })).mode).toBe('stream');
  });

  it('opens the mouth with the fish key, voice and model, and the ears with the deepgram key', async () => {
    runtimeFor(config(), fullEnv());
    const deps = mocks.streamDeps.current!;
    const ears = vi.fn(async () => ({}));
    mocks.fluxEars.mockReturnValue(ears);
    const events = {} as Parameters<StreamDeps['openEars']>[1];

    await deps.openMouth();
    expect(mocks.openFishSocket).toHaveBeenCalledWith(FISH_KEY);
    expect(mocks.openMouth).toHaveBeenCalledWith(mocks.openFishSocket.mock.results[0].value, {
      voiceId: 'voice-test',
      model: 's3-pro',
      latency: 'low',
    });

    await deps.openEars('pl-PL', events);
    expect(mocks.fluxEars).toHaveBeenCalledWith(DEEPGRAM_KEY);
    expect(ears).toHaveBeenCalledWith('pl-PL', events);
  });

  it('starts the stream agent with the standing instructions of the fast mode', async () => {
    const file = join(root, 'instructions.md');
    writeFileSync(file, 'Mów krótko.\n');
    const startFast = vi.fn(async () => agentStub);
    runtimeFor(config({ fastInstructionsFile: file }), fullEnv(), startFast);
    await mocks.streamDeps.current!.startAgent({ task: TASK, policy: 'owner', model: 'haiku' });
    expect(startFast).toHaveBeenCalledWith(expect.objectContaining({ instructions: 'Mów krótko.\n' }));
  });

  it.each(['stream', 'fast'] as const)('gives the standing instructions to the turns of a %s call that fell back to classic', async (mode) => {
    const file = join(root, 'instructions.md');
    writeFileSync(file, 'Mów krótko.\n');
    const consult = vi.fn(async (_input: ConsultInput) => 'Dobrze.');
    (mode === 'stream' ? mocks.streamOpen : mocks.relayOpen).mockRejectedValueOnce(new Error(`${mode}: the line closed`));
    const runtime = runtimeFor(config({ fastInstructionsFile: file }), fullEnv(), undefined, consult);
    const record = await runtime.manager.initiate({ to: TO, task: TASK, mode });
    expect(record).toMatchObject({ mode: 'classic', fallback: { from: mode } });
    expect(await runtime.manager.continueCall(record.callId)).toBe('Dobrze.');
    expect(consult).toHaveBeenCalledWith(expect.objectContaining({ instructions: 'Mów krótko.\n' }));
    await runtime.close();
  });

  it('gives a classic call that never went live no instructions', async () => {
    const file = join(root, 'instructions.md');
    writeFileSync(file, 'Mów krótko.\n');
    const consult = vi.fn(async (_input: ConsultInput) => 'Dobrze.');
    const runtime = runtimeFor(config({ fastInstructionsFile: file }), fullEnv(), undefined, consult);
    const record = await runtime.manager.initiate({ to: TO, task: TASK });
    await runtime.manager.continueCall(record.callId);
    expect(consult.mock.calls[0][0].instructions).toBeUndefined();
    await runtime.close();
  });

  it('keeps a fallen-back call open when the instructions file cannot be read, and names the reason', async () => {
    const file = join(root, 'missing.md');
    const consult = vi.fn(async (_input: ConsultInput) => 'Dobrze.');
    mocks.streamOpen.mockRejectedValueOnce(new Error('stream: the line closed'));
    const runtime = runtimeFor(config({ fastInstructionsFile: file }), fullEnv(), undefined, consult);
    const record = await runtime.manager.initiate({ to: TO, task: TASK, mode: 'stream' });
    expect(await runtime.manager.continueCall(record.callId)).toBe('Dobrze.');
    expect(consult.mock.calls[0][0].instructions).toBeUndefined();
    const current = runtime.manager.get(record.callId);
    expect(current.state).not.toBe('failed');
    expect(formatCallReport(current)).toContain(`Owner instructions not read: calls.json fastInstructionsFile ${file} cannot be read: ENOENT.\n`);
    await runtime.close();
  });

  it('speaks an owner line on a stream call through its session, and refuses continue on it', async () => {
    const runtime = runtimeFor(config(), fullEnv());
    const live = liveCall();
    mocks.streamOpen.mockResolvedValueOnce(live);
    const record = await runtime.manager.initiate({ to: TO, task: TASK, mode: 'stream' });
    await runtime.manager.speak(record.callId, 'Dzień dobry.');
    expect(live.say).toHaveBeenCalledWith('Dzień dobry.');
    await expect(runtime.manager.continueCall(record.callId)).rejects.toThrow('is stream');
  });

  it('sends the relay, stream and media upgrades each to its own handler', async () => {
    const runtime = runtimeFor(config(), fullEnv());
    await runtime.ensureReceiver();
    const { upgrade } = mocks.startIngress.mock.calls[0][0] as {
      upgrade: (pathname: string, request: IncomingMessage, socket: Duplex, head: Buffer) => void;
    };
    const request = {} as IncomingMessage;
    const socket = {} as Duplex;
    const head = Buffer.alloc(0);
    const relayPath = `${RELAY_PATH_PREFIX}secret`;
    const streamPath = `${STREAM_PATH_PREFIX}secret`;

    upgrade(relayPath, request, socket, head);
    upgrade(streamPath, request, socket, head);
    upgrade('/voice/media', request, socket, head);

    expect(mocks.relayUpgrade).toHaveBeenCalledWith(relayPath, request, socket, head);
    expect(mocks.streamUpgrade).toHaveBeenCalledWith(streamPath, request, socket, head);
    expect(mocks.mediaUpgrade).toHaveBeenCalledWith('/voice/media', request, socket, head);
    await runtime.close();
  });

  it('hangs up the fast call that the runtime closes, not only fails it', async () => {
    const runtime = runtimeFor(config(), fullEnv());
    const record = await runtime.manager.initiate({ to: TO, task: TASK, mode: 'fast' });
    await runtime.close();
    expect(provider.calls.get(record.providerCallId!)?.hungUp).toBe(true);
    expect(runtime.manager.get(record.callId)).toMatchObject({ state: 'failed', hungUp: true });
  });

  it('leaves a call that another runtime holds open when this runtime closes', async () => {
    const other = runtimeFor(config(), fullEnv());
    const foreign = await other.manager.initiate({ to: TO, task: TASK, mode: 'fast' });
    const runtime = runtimeFor(config(), fullEnv());
    await runtime.close();
    expect(runtime.manager.get(foreign.callId)).toMatchObject({ state: 'initiated' });
    await other.close();
  });

  it('refuses a fast call whose instructions file cannot be read when claude is not on the PATH', async () => {
    process.env.PATH = join(root, 'empty');
    const startFast = vi.fn(async () => agentStub);
    mocks.relayOpen.mockImplementationOnce(async () => {
      await mocks.relayDeps.current!.startAgent({ task: TASK, policy: 'owner', model: 'haiku' });
      return liveCall();
    });
    const runtime = runtimeFor(config({ fastInstructionsFile: join(root, 'missing.md') }), fullEnv(), startFast);
    await expect(runtime.manager.initiate({ to: TO, task: TASK, mode: 'fast' })).rejects.toThrow(/claude is not installed/);
    expect(provider.calls.size).toBe(0);
    expect(runtime.manager.list()[0]).toMatchObject({ state: 'failed', mode: 'fast' });
    expect(startFast).not.toHaveBeenCalled();
    await runtime.close();
  });

  it('refuses an instructions path that is a directory, without reading it', async () => {
    claudeOnPath();
    const startFast = vi.fn(async () => agentStub);
    const runtime = runtimeFor(config({ fastInstructionsFile: root }), fullEnv(), startFast);
    await expect(mocks.relayDeps.current!.startAgent({ task: TASK, policy: 'owner', model: 'haiku' })).rejects.toThrow(
      `calls.json fastInstructionsFile ${root} is not a regular file`,
    );
    expect(startFast).not.toHaveBeenCalled();
    await runtime.close();
  });

  it.each([
    ['is empty', '  \n'],
    ['is larger than 16 KB', 'a'.repeat(16 * 1024 + 1)],
  ])('falls back to classic on a fast call when the instructions file %s, and gives the reason', async (reasonText, text) => {
    claudeOnPath();
    const file = join(root, 'instructions.md');
    writeFileSync(file, text);
    const startFast = vi.fn(async () => agentStub);
    mocks.relayOpen.mockImplementationOnce(async () => {
      await mocks.relayDeps.current!.startAgent({ task: TASK, policy: 'owner', model: 'haiku' });
      return liveCall();
    });
    const runtime = runtimeFor(config({ fastInstructionsFile: file }), fullEnv(), startFast);
    const record = await runtime.manager.initiate({ to: TO, task: TASK, mode: 'fast' });
    expect(record).toMatchObject({ mode: 'classic', fallback: { from: 'fast' } });
    expect(record.fallback?.reason).toContain(reasonText);
    expect(startFast).not.toHaveBeenCalled();
    await runtime.close();
  });

  it('ends the open fast and stream calls on close, and names the mode of each', async () => {
    const runtime = runtimeFor(config(), fullEnv());
    const fast = liveCall();
    const stream = liveCall();
    mocks.relayOpen.mockResolvedValueOnce(fast);
    mocks.streamOpen.mockResolvedValueOnce(stream);
    const fastCall = await runtime.manager.initiate({ to: TO, task: TASK, mode: 'fast' });
    const streamCall = await runtime.manager.initiate({ to: TO, task: TASK, mode: 'stream' });

    await runtime.close();

    expect(fast.close).toHaveBeenCalledTimes(1);
    expect(stream.close).toHaveBeenCalledTimes(1);
    expect(runtime.manager.get(fastCall.callId)).toMatchObject({ state: 'failed', failure: 'fast: the voice runtime closed' });
    expect(runtime.manager.get(streamCall.callId)).toMatchObject({ state: 'failed', failure: 'stream: the voice runtime closed' });
  });
});
