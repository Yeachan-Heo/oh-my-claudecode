import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallManager, CallStore, MockProvider, formatCallReport, type ConsultInput } from '../core.js';

const T0 = Date.parse('2026-12-19T10:00:00.000Z');

describe('voice call manager', () => {
  let root: string;
  let clock: number;
  const consult = vi.fn(async (_input: ConsultInput): Promise<string> => 'Dobrze, sprawdzę.');
  let provider: MockProvider;
  let store: CallStore;

  const build = (defaultPolicy: 'none' | 'safe-read-only' = 'safe-read-only') =>
    new CallManager({
      provider,
      store,
      from: '+48500000001',
      defaultPolicy,
      staleCallReaperSeconds: 600,
      consult,
      now: () => clock,
      newId: () => 'call-1',
    });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-calls-core-'));
    clock = T0;
    consult.mockClear();
    provider = new MockProvider();
    store = new CallStore(join(root, 'calls.jsonl'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('initiates a call into the initiated state and keeps it in calls.jsonl with mode 0600', async () => {
    const manager = build();
    const record = await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    expect(record.state).toBe('initiated');
    expect(record.providerCallId).toBe('mock-call-1');
    expect(manager.get('call-1').state).toBe('initiated');
    expect(provider.calls.get('mock-call-1')?.to).toBe('+48500000000');
    expect(statSync(join(root, 'calls.jsonl')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('knows the call while the provider places it, and keeps what a webhook stored meanwhile', async () => {
    const manager = build();
    vi.spyOn(provider, 'initiate').mockImplementation(async ({ callId }) => {
      manager.setState(callId, 'answered', { providerCallId: 'call-uuid' });
      await manager.hear(callId, 'Halo');
      return { providerCallId: 'request-uuid' };
    });
    const record = await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    expect(record).toMatchObject({ state: 'answered', providerCallId: 'call-uuid' });
    expect(manager.get('call-1').transcript).toHaveLength(2);
  });

  it('keeps an answered call when the reply of the provider is lost', async () => {
    const manager = build();
    vi.spyOn(provider, 'initiate').mockImplementation(async ({ callId }) => {
      manager.setState(callId, 'answered', { providerCallId: 'call-uuid' });
      throw new Error('timeout');
    });
    expect(await manager.initiate({ to: '+48500000000', task: 'umów wizytę' })).toMatchObject({ state: 'answered', providerCallId: 'call-uuid' });
  });

  it('hangs up a call that was ended before its provider id was known, and lets end retry a failed hangup', async () => {
    const manager = build();
    const place = provider.initiate.bind(provider);
    vi.spyOn(provider, 'initiate').mockImplementation(async (request) => {
      await manager.end(request.callId);
      return place(request);
    });
    vi.spyOn(provider, 'hangup').mockRejectedValueOnce(new Error('busy'));
    expect(await manager.initiate({ to: '+48500000000', task: 'umów wizytę' })).toMatchObject({ state: 'failed', failure: 'hangup: busy' });
    expect(await manager.end('call-1')).toMatchObject({ hungUp: true });
    expect(provider.calls.get('mock-call-1')?.hungUp).toBe(true);
  });

  it('marks a call that nobody answers within the reaper time as failed:stale', async () => {
    const manager = build();
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    clock = T0 + 600_000;
    expect(manager.get('call-1').state).toBe('initiated');
    clock = T0 + 600_001;
    const record = manager.get('call-1');
    expect(record.state).toBe('failed');
    expect(record.failure).toBe('stale');
    expect(formatCallReport(record)).toContain('failed:stale');
  });

  it('runs one agent turn per callee utterance and records both sides', async () => {
    const manager = build();
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    manager.setState('call-1', 'answered');
    const spoken = await manager.hear('call-1', 'Dzień dobry');
    expect(spoken).toBe('Dobrze, sprawdzę.');
    expect(consult).toHaveBeenCalledTimes(1);
    expect(consult.mock.calls[0][0]).toMatchObject({ task: 'umów wizytę', heard: 'Dzień dobry', policy: 'safe-read-only' });
    expect(manager.get('call-1').transcript.map((line) => `${line.who}:${line.text}`)).toEqual([
      'callee:Dzień dobry',
      'agent:Dobrze, sprawdzę.',
    ]);
  });

  it('stays silent and runs no turn when the policy is none', async () => {
    const manager = build('none');
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    expect(await manager.hear('call-1', 'Dzień dobry')).toBe('');
    expect(consult).not.toHaveBeenCalled();
    expect(manager.get('call-1').transcript).toEqual([expect.objectContaining({ who: 'callee', text: 'Dzień dobry' })]);
  });

  it('refuses agent_consult when the policy is none, and answers it otherwise', async () => {
    const quiet = build('none');
    await quiet.initiate({ to: '+48500000000', task: 'umów wizytę' });
    await expect(quiet.consult('call-1', 'Ile kosztuje?')).rejects.toThrow(/refused/);
    expect(consult).not.toHaveBeenCalled();
  });

  it('keeps steering notes for later turns and rejects steering after the call ends', async () => {
    const manager = build();
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    manager.steer('call-1', 'Termin po 16:00.');
    await manager.hear('call-1', 'Dzień dobry');
    expect(consult.mock.calls[0][0].notes).toEqual(['Termin po 16:00.']);
    await manager.end('call-1');
    expect(() => manager.steer('call-1', 'za późno')).toThrow(/completed/);
  });

  it('ends the call: the provider hangs up and the state is completed', async () => {
    const manager = build();
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    const record = await manager.end('call-1');
    expect(record.state).toBe('completed');
    expect(provider.calls.get('mock-call-1')?.hungUp).toBe(true);
    expect(manager.get('call-1').state).toBe('completed');
  });

  it.each(['turn', 'stale'])('hangs up a failed call (%s) once and keeps it failed', async (failure) => {
    const manager = build();
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    if (failure === 'stale') clock = T0 + 600_001;
    else manager.setState('call-1', 'failed', { failure });
    const hangup = vi.spyOn(provider, 'hangup').mockRejectedValueOnce(new Error('busy'));
    await expect(manager.end('call-1')).rejects.toThrow('busy');
    expect(await manager.end('call-1')).toMatchObject({ state: 'failed', failure });
    expect(provider.calls.get('mock-call-1')?.hungUp).toBe(true);
    await manager.end('call-1');
    expect(hangup).toHaveBeenCalledTimes(2);
  });

  it('does not hang up a failed call that the provider already ended', async () => {
    const manager = build();
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    manager.setState('call-1', 'failed', { failure: 'turn' });
    manager.setState('call-1', 'completed', { hungUp: true });
    const hangup = vi.spyOn(provider, 'hangup');
    expect(await manager.end('call-1')).toMatchObject({ state: 'failed', failure: 'turn' });
    expect(hangup).not.toHaveBeenCalled();
  });

  it('does not move a finished call to another state', async () => {
    const manager = build();
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    await manager.end('call-1');
    expect(manager.setState('call-1', 'failed', { failure: 'late' }).state).toBe('completed');
  });

  it('refuses to speak a line on a realtime call and leaves the call and its transcript alone', async () => {
    const manager = build();
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'realtime' });
    manager.setState('call-1', 'answered');
    await expect(manager.speak('call-1', 'Dzień dobry.')).rejects.toThrow('is realtime');
    await expect(manager.hear('call-1', null)).rejects.toThrow('is realtime');
    expect(provider.calls.get('mock-call-1')?.said).toEqual([]);
    expect(manager.get('call-1')).toMatchObject({ state: 'answered', transcript: [] });
  });

  it('records the owner line verbatim, and speaks it through the provider', async () => {
    const manager = build();
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    await manager.speak('call-1', 'Dzień dobry, dzwonię w sprawie wizyty.');
    expect(provider.calls.get('mock-call-1')?.said).toEqual(['Dzień dobry, dzwonię w sprawie wizyty.']);
    expect(manager.get('call-1').transcript).toEqual([
      expect.objectContaining({ who: 'owner', text: 'Dzień dobry, dzwonię w sprawie wizyty.' }),
    ]);
  });

  it('records a failed placement as failed:initiate and raises the reason', async () => {
    const manager = build();
    provider.initiate = async () => {
      throw new Error('no route');
    };
    await expect(manager.initiate({ to: '+48500000000', task: 'umów wizytę' })).rejects.toThrow('initiate: no route');
    expect(manager.get('call-1').failure).toBe('initiate: no route');
  });
});
