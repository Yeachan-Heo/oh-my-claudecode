/**
 * `omc voice serve`: it refuses without the switch, without ownerNumber, or when the port is taken; it starts, prints the port
 * without any number, and closes the runtime on a stop signal. The runtime is a stand-in: nothing listens on a real port.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallsConfig } from '../../../voice/calls/config.js';
import type { VoiceRuntime } from '../../../voice/calls/runtime.js';
import { voiceCommand } from '../voice-serve.js';

// Made-up number only.
const OWNER = '+48500000001';
const ON = { OMC_VOICE_CALL: '1' };

function config(overrides: Partial<CallsConfig> = {}): CallsConfig {
  return {
    provider: 'twilio',
    port: 8080,
    language: 'pl-PL',
    defaultPolicy: 'safe-read-only',
    defaultMode: 'classic',
    fastModel: 'haiku',
    fishModel: 'fish-model',
    realtimeModel: 'realtime-model',
    consultModel: 'consult-model',
    staleCallReaperSeconds: 600,
    ownerNumber: OWNER,
    ...overrides,
  } as CallsConfig;
}

/** A runtime whose receiver starts as `ensureReceiver` says; `close` is counted. */
function fakeRuntime(ensureReceiver: () => Promise<void>) {
  const close = vi.fn(async () => undefined);
  const runtime = { ensureReceiver: vi.fn(ensureReceiver), close } as unknown as VoiceRuntime;
  return { runtime, close };
}

let logs: string[];
let errors: string[];

beforeEach(() => {
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

const serve = (env: NodeJS.ProcessEnv, cfg: CallsConfig, createRuntime: () => VoiceRuntime) =>
  voiceCommand({ env, readConfig: () => cfg, createRuntime: () => createRuntime() }).parseAsync(['serve'], { from: 'user' });

describe('omc voice serve', () => {
  it('refuses to start without OMC_VOICE_CALL=1, and builds no runtime', async () => {
    const createRuntime = vi.fn(() => fakeRuntime(async () => undefined).runtime);
    await voiceCommand({ env: {}, readConfig: () => config(), createRuntime }).parseAsync(['serve'], { from: 'user' });
    expect(errors.join('\n')).toMatch(/OMC_VOICE_CALL=1/);
    expect(createRuntime).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('refuses to start with the mock provider, which opens no port, and builds no runtime', async () => {
    const createRuntime = vi.fn(() => fakeRuntime(async () => undefined).runtime);
    await voiceCommand({ env: ON, readConfig: () => config({ provider: 'mock' }), createRuntime }).parseAsync(['serve'], {
      from: 'user',
    });
    expect(errors.join('\n')).toMatch(/mock provider does not open a port/);
    expect(errors.join('\n')).toContain('set provider to twilio in calls.json');
    expect(logs.join('\n')).not.toContain('listening');
    expect(createRuntime).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('refuses to start without ownerNumber, and builds no runtime', async () => {
    const createRuntime = vi.fn(() => fakeRuntime(async () => undefined).runtime);
    await voiceCommand({ env: ON, readConfig: () => config({ ownerNumber: undefined }), createRuntime }).parseAsync(['serve'], {
      from: 'user',
    });
    expect(errors.join('\n')).toMatch(/ownerNumber/);
    expect(createRuntime).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('refuses with a clear message when the port is taken, and closes the runtime it built', async () => {
    const busy = Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1:8080'), { code: 'EADDRINUSE' });
    const { runtime, close } = fakeRuntime(async () => {
      throw busy;
    });
    await serve(ON, config(), () => runtime);
    expect(errors.join('\n')).toMatch(/port 8080 on 127.0.0.1 is already in use/);
    expect(close).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it('reports a start that fails for another reason without a number, and exits 1', async () => {
    const { runtime } = fakeRuntime(async () => {
      throw new Error(`twilio secret missing for ${OWNER}`);
    });
    await serve(ON, config(), () => runtime);
    expect(errors.join('\n')).toMatch(/cannot start: twilio secret missing for \[owner number\]$/);
    expect(errors.join('\n')).not.toContain(OWNER);
    expect(process.exitCode).toBe(1);
  });

  it('starts, prints the port without any number, and closes the runtime on SIGINT', async () => {
    const { runtime, close } = fakeRuntime(async () => undefined);
    const once = vi.spyOn(process, 'once');
    const serving = serve(ON, config(), () => runtime);
    await vi.waitFor(() => expect(logs.join('\n')).toContain('listening on 127.0.0.1:8080'));
    const stop = once.mock.calls.find(([name]) => name === 'SIGINT')?.[1] as (() => void) | undefined;
    expect(stop).toBeTypeOf('function');
    stop?.();
    await serving;
    expect(close).toHaveBeenCalledTimes(1);
    expect([...logs, ...errors].join('\n')).not.toContain(OWNER);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('also stops on SIGTERM', async () => {
    const { runtime, close } = fakeRuntime(async () => undefined);
    const once = vi.spyOn(process, 'once');
    const serving = serve(ON, config(), () => runtime);
    await vi.waitFor(() => expect(logs.join('\n')).toContain('listening'));
    const stop = once.mock.calls.find(([name]) => name === 'SIGTERM')?.[1] as (() => void) | undefined;
    stop?.();
    await serving;
    expect(close).toHaveBeenCalledTimes(1);
  });
});
