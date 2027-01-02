/**
 * `omc voice serve` with OMC_PHONE=1: it serves only the phone's missed call, needs phone.missedCall and the Twilio auth
 * token, prints no token, and leaves the four call modes of calls.json as they were. The receiver is a stand-in here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhoneConfig } from '../../../phone/config.js';
import type { MissedCallServer } from '../../../phone/missed-call.js';
import { CALL_MODES, type CallsConfig } from '../../../voice/calls/config.js';
import type { VoiceRuntime } from '../../../voice/calls/runtime.js';
import { voiceCommand, type VoiceServeOptions } from '../voice-serve.js';

// Made-up number and token only.
const OWNER = '+48500100200';
const TOKEN = 'token-test-0000000000000002';
// A second made-up token, for the copy in secrets.env.
const FILE_TOKEN = 'token-test-0000000000000003';
const PHONE = { OMC_PHONE: '1' };
const BOTH = { OMC_PHONE: '1', OMC_VOICE_CALL: '1' };
const SECRETS = { OMC_TWILIO_AUTH_TOKEN: TOKEN };

function phoneConfig(overrides: Partial<PhoneConfig> = {}): PhoneConfig {
  return {
    accountId: 'AC00000000000000000000000000000001',
    from: '+48500100300',
    ownerNumber: OWNER,
    missedCallPort: 8093,
    missedCall: true,
    callNote: false,
    publicBaseUrl: 'https://phone.example.test',
    ...overrides,
  } as PhoneConfig;
}

function callsConfig(overrides: Partial<CallsConfig> = {}): CallsConfig {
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
function fakeRuntime() {
  const close = vi.fn(async () => undefined);
  const runtime = { ensureReceiver: vi.fn(async () => undefined), close } as unknown as VoiceRuntime;
  return { runtime, close };
}

/** A missed-call server stand-in on the given port; `close` is counted. */
function fakeServer(port: number) {
  const close = vi.fn(async () => undefined);
  const server: MissedCallServer = { port, close };
  return { server, close };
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

async function serveWith(options: VoiceServeOptions): Promise<void> {
  await voiceCommand(options).parseAsync(['serve'], { from: 'user' });
}

describe('omc voice serve with the phone switch', () => {
  it('serves the missed call with phone.missedCall on, prints the port and no token, and stops on SIGINT', async () => {
    const { server, close } = fakeServer(8093);
    const startMissedCall = vi.fn(async (_config: PhoneConfig, _token: string) => server);
    const createRuntime = vi.fn(() => fakeRuntime().runtime);
    const once = vi.spyOn(process, 'once');

    const serving = serveWith({
      env: PHONE,
      readPhoneConfig: () => phoneConfig(),
      secrets: () => SECRETS,
      startMissedCall,
      createRuntime,
      readConfig: () => callsConfig(),
    });
    await vi.waitFor(() => expect(logs.join('\n')).toContain('listening on 127.0.0.1:8093'));
    const stop = once.mock.calls.find(([name]) => name === 'SIGINT')?.[1] as (() => void) | undefined;
    expect(stop).toBeTypeOf('function');
    stop?.();
    await serving;

    expect(startMissedCall).toHaveBeenCalledWith(expect.objectContaining({ missedCall: true }), TOKEN);
    expect(createRuntime).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect([...logs, ...errors].join('\n')).not.toContain(TOKEN);
    expect([...logs, ...errors].join('\n')).not.toContain(OWNER);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('refuses with phone.missedCall off, and starts nothing', async () => {
    const startMissedCall = vi.fn(async () => fakeServer(8093).server);
    await serveWith({
      env: PHONE,
      readPhoneConfig: () => phoneConfig({ missedCall: false }),
      secrets: () => SECRETS,
      startMissedCall,
    });
    expect(errors.join('\n')).toMatch(/missed call is off/);
    expect(startMissedCall).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('refuses without the Twilio auth token, names the key, and prints no value', async () => {
    const startMissedCall = vi.fn(async () => fakeServer(8093).server);
    await serveWith({
      env: PHONE,
      readPhoneConfig: () => phoneConfig(),
      secrets: () => ({}),
      keysFile: () => ({}),
      startMissedCall,
    });
    expect(errors.join('\n')).toContain('OMC_TWILIO_AUTH_TOKEN');
    expect(startMissedCall).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('starts the receiver with the token of secrets.env when the environment has none', async () => {
    const { server, close } = fakeServer(8093);
    const startMissedCall = vi.fn(async (_config: PhoneConfig, _token: string) => server);
    const keysFile = vi.fn(() => ({ OMC_TWILIO_AUTH_TOKEN: FILE_TOKEN }));
    const serving = serveWith({
      env: PHONE,
      readPhoneConfig: () => phoneConfig(),
      secrets: () => ({}),
      keysFile,
      startMissedCall,
    });
    await vi.waitFor(() => expect(logs.join('\n')).toContain('listening on 127.0.0.1:8093'));
    process.emit('SIGINT');
    await serving;

    expect(keysFile).toHaveBeenCalledTimes(1);
    expect(startMissedCall).toHaveBeenCalledWith(expect.objectContaining({ missedCall: true }), FILE_TOKEN);
    expect(close).toHaveBeenCalledTimes(1);
    expect([...logs, ...errors].join('\n')).not.toContain(FILE_TOKEN);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('uses the environment token before the one in secrets.env, and does not read the file', async () => {
    const startMissedCall = vi.fn(async () => fakeServer(8093).server);
    const keysFile = vi.fn(() => ({ OMC_TWILIO_AUTH_TOKEN: FILE_TOKEN }));
    const serving = serveWith({
      env: PHONE,
      readPhoneConfig: () => phoneConfig(),
      secrets: () => SECRETS,
      keysFile,
      startMissedCall,
    });
    await vi.waitFor(() => expect(logs.join('\n')).toContain('listening on 127.0.0.1:8093'));
    process.emit('SIGINT');
    await serving;

    expect(startMissedCall).toHaveBeenCalledWith(expect.objectContaining({ missedCall: true }), TOKEN);
    expect(keysFile).not.toHaveBeenCalled();
    expect([...logs, ...errors].join('\n')).not.toContain(FILE_TOKEN);
  });

  it('refuses with a reason when secrets.env cannot be read, and prints no value', async () => {
    const startMissedCall = vi.fn(async () => fakeServer(8093).server);
    await serveWith({
      env: PHONE,
      readPhoneConfig: () => phoneConfig(),
      secrets: () => ({}),
      keysFile: () => {
        throw new Error('EACCES: permission denied, open secrets.env');
      },
      startMissedCall,
    });
    expect(errors.join('\n')).toContain('EACCES');
    expect(startMissedCall).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('prints no token from secrets.env when the start fails', async () => {
    await serveWith({
      env: PHONE,
      readPhoneConfig: () => phoneConfig(),
      secrets: () => ({}),
      keysFile: () => ({ OMC_TWILIO_AUTH_TOKEN: FILE_TOKEN }),
      startMissedCall: async () => {
        throw new Error(`receiver failed with ${FILE_TOKEN}`);
      },
    });
    expect(errors.join('\n')).toMatch(/cannot start: receiver failed with \[token\]$/);
    expect(errors.join('\n')).not.toContain(FILE_TOKEN);
    expect(logs.join('\n')).not.toContain(FILE_TOKEN);
    expect(process.exitCode).toBe(1);
  });

  it('names the port when it is taken, and prints no token', async () => {
    const busy = Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1:8093'), { code: 'EADDRINUSE' });
    await serveWith({
      env: PHONE,
      readPhoneConfig: () => phoneConfig(),
      secrets: () => SECRETS,
      startMissedCall: async () => {
        throw busy;
      },
    });
    expect(errors.join('\n')).toMatch(/port 8093 on 127.0.0.1 is already in use/);
    expect(errors.join('\n')).not.toContain(TOKEN);
    expect(process.exitCode).toBe(1);
  });

  it('reports a start that fails for another reason with the token masked', async () => {
    await serveWith({
      env: PHONE,
      readPhoneConfig: () => phoneConfig(),
      secrets: () => SECRETS,
      startMissedCall: async () => {
        throw new Error(`receiver failed with ${TOKEN}`);
      },
    });
    expect(errors.join('\n')).toMatch(/cannot start: receiver failed with \[token\]$/);
    expect(errors.join('\n')).not.toContain(TOKEN);
    expect(process.exitCode).toBe(1);
  });

  it('uses the call switch first when both switches are on, as before', async () => {
    const startMissedCall = vi.fn(async () => fakeServer(8093).server);
    const createRuntime = vi.fn(() => fakeRuntime().runtime);
    const readPhoneConfig = vi.fn(() => phoneConfig());
    const serving = serveWith({
      env: BOTH,
      readConfig: () => callsConfig(),
      createRuntime,
      readPhoneConfig,
      secrets: () => SECRETS,
      startMissedCall,
    });
    await vi.waitFor(() => expect(logs.join('\n')).toContain('listening on 127.0.0.1:8080'));
    process.emit('SIGINT');
    await serving;

    expect(createRuntime).toHaveBeenCalledTimes(1);
    expect(readPhoneConfig).not.toHaveBeenCalled();
    expect(startMissedCall).not.toHaveBeenCalled();
  });

  it('refuses with both switches off, and reads no phone settings', async () => {
    const readPhoneConfig = vi.fn(() => phoneConfig());
    await serveWith({ env: {}, readPhoneConfig, readConfig: () => callsConfig() });
    expect(errors.join('\n')).toMatch(/OMC_VOICE_CALL=1/);
    expect(readPhoneConfig).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});

describe('the four call modes of calls.json with OMC_VOICE_CALL=1', () => {
  it.each(CALL_MODES)('starts the runtime for defaultMode %s, as before, and no phone receiver', async (mode) => {
    const { runtime, close } = fakeRuntime();
    const createRuntime = vi.fn((_config: CallsConfig) => runtime);
    const startMissedCall = vi.fn(async () => fakeServer(8093).server);
    const readPhoneConfig = vi.fn(() => phoneConfig());
    const config = callsConfig({ defaultMode: mode });
    const serving = serveWith({
      env: { OMC_VOICE_CALL: '1' },
      readConfig: () => config,
      createRuntime,
      readPhoneConfig,
      startMissedCall,
    });
    await vi.waitFor(() => expect(logs.join('\n')).toContain('listening on 127.0.0.1:8080'));
    process.emit('SIGINT');
    await serving;

    expect(createRuntime).toHaveBeenCalledWith(config);
    expect(close).toHaveBeenCalledTimes(1);
    expect(readPhoneConfig).not.toHaveBeenCalled();
    expect(startMissedCall).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });
});
