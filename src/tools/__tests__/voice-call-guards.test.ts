import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallManager, CallStore, MockProvider } from '../../voice/calls/core.js';
import type { VoiceRuntime } from '../../voice/calls/runtime.js';
import { voiceCallHandler } from '../voice-call-tools.js';

const env = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../utils/config-dir.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClaudeConfigDir: () => env.dir,
}));

const TO = '+48123456789';
const TASK = 'Zapytaj o termin';

interface FakeOptions {
  provider?: string;
  mode?: 'classic' | 'realtime';
  state?: string;
  fishVoiceId?: string;
}

/** A runtime whose manager answers from a small state; the tests check which calls reach it. */
function fakeRuntime(options: FakeOptions = {}) {
  let state = options.state ?? 'answered';
  let reportedAt: string | undefined;
  const current = () => ({
    callId: 'c1',
    to: TO,
    task: TASK,
    policy: 'owner',
    mode: options.mode ?? 'classic',
    state,
    transcript: [],
    notes: [],
    reportedAt,
  });
  const manager = {
    initiate: vi.fn(async () => ({ callId: 'c1', mode: options.mode ?? 'classic', policy: 'owner' })),
    get: vi.fn(() => current()),
    speak: vi.fn(async () => current()),
    sayOnCall: vi.fn(async () => undefined),
    continueCall: vi.fn(async () => 'Dobrze.'),
    end: vi.fn(async () => {
      state = 'completed';
      return current();
    }),
    markReported: vi.fn(() => {
      reportedAt = '2026-12-22T10:00:00.000Z';
    }),
  };
  const report = vi.fn(async () => ({ delivered: true, notes: [] as string[] }));
  const runtime = {
    config: { provider: options.provider ?? 'twilio', defaultPolicy: 'none', defaultMode: 'classic', fishVoiceId: options.fishVoiceId },
    manager,
    ensureReceiver: vi.fn(async () => undefined),
    report,
  };
  return { runtime: runtime as unknown as VoiceRuntime, manager, report };
}

const REALTIME_KEY = ['sk', 'test', 'key'].join('-');

afterEach(() => {
  delete process.env.OMC_VOICE_REALTIME_API_KEY;
  delete process.env.OMC_SECRETS_HELPER;
});

describe('voice_call refusals', () => {
  it('refuses speak_to_user and continue_call on a realtime call and says why', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-voice-guards-'));
    try {
      const provider = new MockProvider();
      const manager = new CallManager({
        provider,
        store: new CallStore(join(root, 'calls.jsonl')),
        from: '+48500000001',
        defaultPolicy: 'owner',
        staleCallReaperSeconds: 600,
        consult: vi.fn(async () => 'Dobrze.'),
        now: () => Date.parse('2026-12-22T10:00:00.000Z'),
        newId: () => 'call-1',
      });
      await manager.initiate({ to: TO, task: TASK, policy: 'owner', mode: 'realtime' });
      manager.setState('call-1', 'answered');
      const speakSpy = vi.spyOn(manager, 'speak');
      const continueSpy = vi.spyOn(manager, 'continueCall');
      const saySpy = vi.spyOn(provider, 'say');
      const handler = voiceCallHandler(() => ({ manager }) as unknown as VoiceRuntime);

      const speak = await handler({ action: 'speak_to_user', callId: 'call-1', text: 'Dzień dobry.' });
      const next = await handler({ action: 'continue_call', callId: 'call-1' });

      expect(speak.isError).toBe(true);
      expect(speak.content[0].text).toContain('realtime call');
      expect(next.isError).toBe(true);
      expect(next.content[0].text).toContain('realtime call');
      expect(speakSpy).not.toHaveBeenCalled();
      expect(continueSpy).not.toHaveBeenCalled();
      expect(saySpy).not.toHaveBeenCalled();
      expect(provider.calls.get('mock-call-1')?.said).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('says a realtime call that has ended is ended, not that it wants steer_call', async () => {
    const { runtime, manager } = fakeRuntime({ mode: 'realtime', state: 'completed' });
    const handler = voiceCallHandler(() => runtime);
    for (const args of [
      { action: 'speak_to_user', callId: 'c1', text: 'Dzień dobry.' },
      { action: 'continue_call', callId: 'c1' },
    ]) {
      const result = await handler(args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('call c1 is completed');
      expect(result.content[0].text).not.toContain('steer_call');
    }
    expect(manager.speak).not.toHaveBeenCalled();
    expect(manager.continueCall).not.toHaveBeenCalled();
  });

  it('refuses realtime mode with policy none before the call is placed', async () => {
    process.env.OMC_VOICE_REALTIME_API_KEY = REALTIME_KEY;
    const { runtime, manager } = fakeRuntime({});
    const result = await voiceCallHandler(() => runtime)({ action: 'initiate_call', to: TO, task: TASK, mode: 'realtime', policy: 'none' });
    expect(result.isError).toBe(true);
    expect(manager.initiate).not.toHaveBeenCalled();
    expect(runtime.ensureReceiver).not.toHaveBeenCalled();
  });

  it('says that the mock provider placed no call', async () => {
    const { runtime } = fakeRuntime({ provider: 'mock' });
    const result = await voiceCallHandler(() => runtime)({ action: 'initiate_call', to: TO, task: TASK, policy: 'owner' });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('mock provider: no real call was placed.');
  });

  it('a repeated end_call does not deliver the report twice', async () => {
    const { runtime, report } = fakeRuntime({});
    const handler = voiceCallHandler(() => runtime);
    await handler({ action: 'end_call', callId: 'c1' });
    const second = await handler({ action: 'end_call', callId: 'c1' });
    expect(report).toHaveBeenCalledTimes(1);
    expect(second.isError).toBeUndefined();
  });

  it('a failed hangup is tried again by the next end_call on the same handler', async () => {
    const { runtime, manager, report } = fakeRuntime({});
    manager.end.mockRejectedValueOnce(new Error('hangup refused'));
    const handler = voiceCallHandler(() => runtime);
    const first = await handler({ action: 'end_call', callId: 'c1' });
    expect(first.isError).toBe(true);
    expect(report).not.toHaveBeenCalled();
    const second = await handler({ action: 'end_call', callId: 'c1' });
    expect(second.isError).toBeUndefined();
    expect(manager.end).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('a report the pane did not get is given again by the next end_call on the same handler', async () => {
    const { runtime, manager, report } = fakeRuntime({});
    report.mockResolvedValueOnce({ delivered: false, notes: ['report not given to the pane: pane closed'] });
    const handler = voiceCallHandler(() => runtime);
    const first = await handler({ action: 'end_call', callId: 'c1' });
    expect(first.content[0].text).toContain('report not given to the pane: pane closed');
    expect(manager.markReported).not.toHaveBeenCalled();
    const second = await handler({ action: 'end_call', callId: 'c1' });
    expect(report).toHaveBeenCalledTimes(2);
    expect(manager.markReported).toHaveBeenCalledTimes(1);
    expect(second.content[0].text).toContain('Call c1 completed.');
  });

  it('two overlapping end_calls hang up once and give the report once', async () => {
    const { runtime, manager, report } = fakeRuntime({});
    let release: () => void = () => undefined;
    report.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { delivered: true, notes: [] };
    });
    const handler = voiceCallHandler(() => runtime);
    const first = handler({ action: 'end_call', callId: 'c1' });
    const second = handler({ action: 'end_call', callId: 'c1' });
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(manager.end).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(1);
    expect(a.isError).toBeUndefined();
    expect(b.content[0].text).toBe(a.content[0].text);
  });
});

describe('realtime key from a helper slower than the hook budget', () => {
  beforeEach(() => {
    env.dir = mkdtempSync(join(tmpdir(), 'voice-slow-helper-'));
    const line = `setTimeout(() => console.log('OMC_VOICE_REALTIME_API_KEY=${['sk', 'slow', 'key'].join('-')}'), 1500)`;
    writeFileSync(
      join(env.dir, '.omc-config.json'),
      JSON.stringify({ secrets: { command: [process.execPath, '-e', line], helperTimeoutSeconds: 5 } }),
    );
    delete process.env.OMC_VOICE_REALTIME_API_KEY;
    process.env.OMC_SECRETS_HELPER = '1';
  });

  afterEach(() => {
    rmSync(env.dir, { recursive: true, force: true });
  });

  it('the voice tool runs the helper with the configured limit, so a key that arrives after the hook budget still counts', async () => {
    // A fresh module: the helper's memo of the earlier tests in this file must not answer for this one.
    vi.resetModules();
    const fresh = await import('../voice-call-tools.js');
    const { runtime, manager } = fakeRuntime({});
    const result = await fresh.voiceCallHandler(() => runtime)({ action: 'initiate_call', to: TO, task: TASK, mode: 'realtime', policy: 'owner' });
    expect(result.isError).toBeUndefined();
    expect(manager.initiate).toHaveBeenCalledTimes(1);
  });
});

describe('realtime key from the secrets helper', () => {
  beforeEach(() => {
    env.dir = mkdtempSync(join(tmpdir(), 'voice-secrets-'));
    const line = `console.log('OMC_VOICE_REALTIME_API_KEY=${['sk', 'helper', 'key'].join('-')}')`;
    writeFileSync(join(env.dir, '.omc-config.json'), JSON.stringify({ secrets: { command: [process.execPath, '-e', line] } }));
    delete process.env.OMC_VOICE_REALTIME_API_KEY;
  });

  afterEach(() => {
    rmSync(env.dir, { recursive: true, force: true });
  });

  it('starts a realtime call when the key is only in the helper', async () => {
    process.env.OMC_SECRETS_HELPER = '1';
    const { runtime, manager } = fakeRuntime({});
    const result = await voiceCallHandler(() => runtime)({ action: 'initiate_call', to: TO, task: TASK, mode: 'realtime', policy: 'owner' });
    expect(result.isError).toBeUndefined();
    expect(manager.initiate).toHaveBeenCalledTimes(1);
  });

  it('refuses the same call when the helper switch is off', async () => {
    const { runtime, manager } = fakeRuntime({});
    const result = await voiceCallHandler(() => runtime)({ action: 'initiate_call', to: TO, task: TASK, mode: 'realtime', policy: 'owner' });
    expect(result.isError).toBe(true);
    expect(manager.initiate).not.toHaveBeenCalled();
  });
});

describe('stream keys from the secrets helper', () => {
  beforeEach(() => {
    env.dir = mkdtempSync(join(tmpdir(), 'voice-stream-secrets-'));
    const line = `console.log('OMC_FISH_API_KEY=${['sk', 'fish', 'key'].join('-')}\\nOMC_DEEPGRAM_API_KEY=${['sk', 'deepgram', 'key'].join('-')}')`;
    writeFileSync(join(env.dir, '.omc-config.json'), JSON.stringify({ secrets: { command: [process.execPath, '-e', line] } }));
    delete process.env.OMC_FISH_API_KEY;
    delete process.env.OMC_DEEPGRAM_API_KEY;
    process.env.OMC_SECRETS_HELPER = '1';
  });

  afterEach(() => {
    rmSync(env.dir, { recursive: true, force: true });
    delete process.env.OMC_FISH_API_KEY;
    delete process.env.OMC_DEEPGRAM_API_KEY;
  });

  it('starts a named stream call when both keys are only in the helper', async () => {
    // A fresh module: the helper's memo of the earlier tests in this file must not answer for this one.
    vi.resetModules();
    const fresh = await import('../voice-call-tools.js');
    const { runtime, manager } = fakeRuntime({ fishVoiceId: 'test-voice-id' });
    const result = await fresh.voiceCallHandler(() => runtime)({ action: 'initiate_call', to: TO, task: TASK, mode: 'stream', policy: 'owner' });
    expect(result.isError).toBeUndefined();
    expect(manager.initiate).toHaveBeenCalledTimes(1);
  });
});
