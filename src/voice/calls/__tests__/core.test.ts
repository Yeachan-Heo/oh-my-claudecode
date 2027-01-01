import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallManager, CallStore, MockProvider, formatCallReport, type CallRecord, type ConsultInput, type LiveCall, type LiveCallWriter, type LiveRest } from '../core.js';

const T0 = Date.parse('2026-12-19T10:00:00.000Z');

interface FakeLive extends LiveCall {
  said: string[];
  closes: number;
  /** The manager the session writes its owner lines to, as the real session does. Set once the manager exists. */
  writer?: LiveCallWriter;
}

/** A live session that records what it is asked. Its first close leaves the given rest; later closes leave nothing. */
function fakeLive(rest: Partial<LiveRest> = {}, failed?: string): FakeLive {
  let open = true;
  const live: FakeLive = {
    failed,
    said: [],
    closes: 0,
    say(text) {
      if (!open) throw new Error('not connected');
      live.said.push(text);
      live.writer?.recordTurn('call-1', [{ who: 'owner', text }]);
    },
    close() {
      live.closes += 1;
      if (!open) return { lines: [], unanswered: null, opening: false };
      open = false;
      return { lines: [], unanswered: null, opening: false, ...rest };
    },
  };
  return live;
}

describe('voice call manager', () => {
  let root: string;
  let clock: number;
  const consult = vi.fn(async (_input: ConsultInput): Promise<string> => 'Dobrze, sprawdzę.');
  let provider: MockProvider;
  let store: CallStore;

  const build = (
    defaultPolicy: 'none' | 'safe-read-only' = 'safe-read-only',
    openLive?: (record: CallRecord) => Promise<LiveCall>,
    readInstructions?: () => string,
  ) =>
    new CallManager({
      provider,
      store,
      from: '+48500000001',
      defaultPolicy,
      staleCallReaperSeconds: 600,
      consult,
      now: () => clock,
      newId: () => 'call-1',
      openLive,
      readInstructions,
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

  it('reports a classic and a realtime call exactly as before', () => {
    const record = {
      callId: 'call-1',
      provider: 'mock',
      to: '+48500000000',
      task: 'umów wizytę',
      policy: 'owner',
      state: 'completed',
      streamSecret: 'secret',
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:01:00.000Z',
      notes: [],
      transcript: [{ at: '2026-12-19T10:00:30.000Z', who: 'callee', text: 'Dzień dobry' }],
    };
    const expected = ['Voice call call-1 to +48500000000: completed.', 'Task: umów wizytę', '- callee: Dzień dobry'].join('\n');
    expect(formatCallReport({ ...record, mode: 'classic' } as CallRecord)).toBe(expected);
    expect(formatCallReport({ ...record, mode: 'realtime' } as CallRecord)).toBe(expected);
    expect(formatCallReport({ ...record, mode: 'realtime', state: 'failed', failure: 'stale' } as CallRecord)).toContain('Voice call call-1 to +48500000000: failed:stale.\n');
  });

  describe('fast calls', () => {
    const TO = '+48500000000';
    const TASK = 'umów wizytę';
    const openFast = (live: FakeLive) => vi.fn(async (_record: CallRecord): Promise<LiveCall> => live);

    it('closes the live session once when nobody answers and the call is marked stale', async () => {
      const live = fakeLive();
      const manager = build('safe-read-only', openFast(live));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      clock = T0 + 600_001;
      expect(manager.get('call-1')).toMatchObject({ state: 'failed', failure: 'stale' });
      await manager.end('call-1');
      expect(live.closes).toBe(1);
    });

    it('closes the live session once when the callee is busy', async () => {
      const live = fakeLive();
      const manager = build('safe-read-only', openFast(live));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'failed', { failure: 'busy' });
      await manager.end('call-1');
      expect(live.closes).toBe(1);
    });

    it('closes the live session once when the dial fails, and says the reason', async () => {
      const live = fakeLive();
      const manager = build('safe-read-only', openFast(live));
      vi.spyOn(provider, 'initiate').mockRejectedValueOnce(new Error('no route'));
      await expect(manager.initiate({ to: TO, task: TASK, mode: 'fast' })).rejects.toThrow('initiate: no route');
      expect(live.closes).toBe(1);
      expect(manager.get('call-1').failure).toBe('initiate: no route');
    });

    it('closes the live session once when the callee hangs up', async () => {
      const live = fakeLive();
      const manager = build('safe-read-only', openFast(live));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'answered');
      manager.setState('call-1', 'completed', { hungUp: true });
      await manager.end('call-1');
      expect(live.closes).toBe(1);
    });

    it('closes the live session once when the owner ends the call', async () => {
      const live = fakeLive();
      const manager = build('safe-read-only', openFast(live));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      await manager.end('call-1');
      await manager.end('call-1');
      expect(live.closes).toBe(1);
    });

    it('writes the lines the live session left unsaved into the final record', async () => {
      const live = fakeLive({ lines: [{ who: 'agent', text: 'Dzień dobry.' }], unanswered: 'Halo?' });
      const manager = build('safe-read-only', openFast(live));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'answered');
      await manager.end('call-1');
      expect(manager.get('call-1').transcript.map((line) => `${line.who}:${line.text}`)).toEqual(['agent:Dzień dobry.', 'callee:Halo?']);
    });

    it('writes the timing of the reply the live session left unsaved as a turn of the record', async () => {
      const timing = { totalMs: 1200, firstTextMs: 5, firstSentMs: 300 };
      const manager = build('safe-read-only', openFast(fakeLive({ lines: [{ who: 'agent', text: 'Do widzenia.' }], timing })));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'answered');
      await manager.end('call-1');
      expect(manager.get('call-1').turns).toEqual([timing]);
    });

    it('opens the live session after the record is written and before the number is dialled', async () => {
      const live = fakeLive();
      const seen: boolean[] = [];
      const open = vi.fn(async (record: CallRecord): Promise<LiveCall> => {
        seen.push(store.load().get(record.callId)?.state === 'initiated' && provider.calls.size === 0);
        return live;
      });
      const manager = build('safe-read-only', open);
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      expect(seen).toEqual([true]);
      expect(provider.calls.get('mock-call-1')?.to).toBe(TO);
    });

    it('refuses a fast call without a session opener, before anything is written', async () => {
      const manager = build();
      await expect(manager.initiate({ to: TO, task: TASK, mode: 'fast' })).rejects.toThrow(/openLive/);
      expect(store.load().size).toBe(0);
      expect(provider.calls.size).toBe(0);
    });

    it('fails the initiate without dialling when claude is not installed', async () => {
      const open = vi.fn(async (): Promise<LiveCall> => {
        throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT', syscall: 'spawn claude' });
      });
      const manager = build('safe-read-only', open);
      await expect(manager.initiate({ to: TO, task: TASK, mode: 'fast' })).rejects.toThrow(/claude is not installed/);
      expect(provider.calls.size).toBe(0);
      expect(manager.get('call-1')).toMatchObject({ state: 'failed', mode: 'fast' });
    });

    it('keeps a fast call classic, with the reason, when the session fails to open for another reason', async () => {
      const open = vi.fn(async (): Promise<LiveCall> => {
        throw new Error('boom');
      });
      const manager = build('safe-read-only', open);
      const record = await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      expect(record).toMatchObject({ state: 'initiated', mode: 'classic', fallback: { from: 'fast', reason: 'boom' } });
      expect(provider.calls.get('mock-call-1')?.to).toBe(TO);
    });

    it('does not dial a call that ended while its session was opening', async () => {
      const live = fakeLive();
      const manager = build('safe-read-only', async () => {
        manager.setState('call-1', 'failed', { failure: 'stale' });
        return live;
      });
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      expect(provider.calls.size).toBe(0);
      expect(live.closes).toBe(1);
    });

    it('says an owner line through the live session, and records it as the owner line', async () => {
      const live = fakeLive();
      const manager = build('safe-read-only', openFast(live));
      live.writer = manager;
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      await manager.speak('call-1', 'Dzień dobry, dzwonię w sprawie wizyty.');
      expect(live.said).toEqual(['Dzień dobry, dzwonię w sprawie wizyty.']);
      expect(provider.calls.get('mock-call-1')?.said).toEqual([]);
      expect(manager.get('call-1').transcript).toEqual([expect.objectContaining({ who: 'owner', text: 'Dzień dobry, dzwonię w sprawie wizyty.' })]);
    });

    it('refuses agent lines on a fast call, and runs no turn for it', async () => {
      const manager = build('safe-read-only', openFast(fakeLive()));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      await expect(manager.hear('call-1', 'Dzień dobry')).rejects.toThrow('is fast');
      expect(consult).not.toHaveBeenCalled();
    });

    it('falls back to classic, and starts one turn for the unanswered callee line', async () => {
      const live = fakeLive({ lines: [{ who: 'agent', text: 'Dzień dobry.' }], unanswered: 'Halo, słucham?' });
      const manager = build('safe-read-only', openFast(live));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'answered');
      const record = manager.fallBackToClassic('call-1', 'relay: no answer');
      expect(record).toMatchObject({ mode: 'classic', fallback: { from: 'fast', reason: 'relay: no answer' }, silentRounds: 0 });
      expect(await manager.takeTurn('call-1', 1000)).toEqual({ state: 'ready', spoken: 'Dobrze, sprawdzę.' });
      expect(consult).toHaveBeenCalledTimes(1);
      expect(consult.mock.calls[0][0]).toMatchObject({ heard: 'Halo, słucham?', opening: false });
      expect(manager.get('call-1').transcript.map((line) => `${line.who}:${line.text}`)).toEqual([
        'agent:Dzień dobry.',
        'callee:Halo, słucham?',
        'agent:Dobrze, sprawdzę.',
      ]);
      expect(live.closes).toBe(1);
    });

    it('hands the callee line that a stream call left unanswered to the first classic turn', async () => {
      const live = fakeLive({ unanswered: 'Ile kosztuje bilet?' });
      const manager = build('safe-read-only', openFast(live));
      await manager.initiate({ to: TO, task: TASK, mode: 'stream' });
      manager.setState('call-1', 'answered');
      manager.fallBackToClassic('call-1', 'stream: agent: claude exited');
      expect(await manager.takeTurn('call-1', 1000)).toEqual({ state: 'ready', spoken: 'Dobrze, sprawdzę.' });
      expect(consult.mock.calls[0][0]).toMatchObject({ heard: 'Ile kosztuje bilet?', opening: false });
      expect(manager.get('call-1')).toMatchObject({ mode: 'classic', fallback: { from: 'stream' } });
    });

    it('falls back with an opening turn when the greeting was not spoken', async () => {
      const manager = build('safe-read-only', openFast(fakeLive({ opening: true })));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.fallBackToClassic('call-1', 'relay: no answer');
      expect(await manager.takeTurn('call-1', 1000)).toEqual({ state: 'ready', spoken: 'Dobrze, sprawdzę.' });
      expect(consult.mock.calls[0][0]).toMatchObject({ heard: null, opening: true });
    });

    it('falls back with the timing of the reply the live session left unsaved as a turn of the record', async () => {
      const timing = { totalMs: 1200, firstTextMs: 5, firstSentMs: 300 };
      const manager = build('safe-read-only', openFast(fakeLive({ lines: [{ who: 'agent', text: 'Dzień dobry.' }], timing })));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'answered');
      manager.fallBackToClassic('call-1', 'relay: no answer');
      expect(manager.get('call-1').turns).toEqual([timing]);
    });

    it('falls back with one turn that says again the reply the callee did not hear', async () => {
      const manager = build('safe-read-only', openFast(fakeLive({ lines: [{ who: 'agent', text: 'Dzień dobry.' }], unheard: true })));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'answered');
      manager.fallBackToClassic('call-1', 'stream: agent: claude exited');
      expect(await manager.takeTurn('call-1', 1000)).toEqual({ state: 'ready', spoken: 'Dobrze, sprawdzę.' });
      expect(consult).toHaveBeenCalledTimes(1);
      expect(consult.mock.calls[0][0]).toMatchObject({ heard: null, opening: false, previousHeard: '' });
    });

    it('falls back with the unanswered line in one turn, which is told the reply was not heard', async () => {
      const manager = build('safe-read-only', openFast(fakeLive({ unanswered: 'Halo?', unheard: true })));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'answered');
      manager.fallBackToClassic('call-1', 'stream: agent: claude exited');
      expect(await manager.takeTurn('call-1', 1000)).toEqual({ state: 'ready', spoken: 'Dobrze, sprawdzę.' });
      expect(consult).toHaveBeenCalledTimes(1);
      expect(consult.mock.calls[0][0]).toMatchObject({ heard: 'Halo?', opening: false, previousHeard: '' });
    });

    it('falls back to a call that only listens when no line is waiting', async () => {
      const manager = build('safe-read-only', openFast(fakeLive({ lines: [{ who: 'agent', text: 'Dzień dobry.' }] })));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.fallBackToClassic('call-1', 'relay: no answer');
      expect(await manager.takeTurn('call-1')).toEqual({ state: 'none' });
      expect(consult).not.toHaveBeenCalled();
      expect(manager.get('call-1').transcript.map((line) => `${line.who}:${line.text}`)).toEqual(['agent:Dzień dobry.']);
    });

    it('falls back with the greeting that was not spoken and told the reply was not heard, as the opening turn', async () => {
      const manager = build('safe-read-only', openFast(fakeLive({ opening: true, unheard: true })));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'answered');
      manager.fallBackToClassic('call-1', 'relay: no answer');
      expect(await manager.takeTurn('call-1', 1000)).toEqual({ state: 'ready', spoken: 'Dobrze, sprawdzę.' });
      expect(consult).toHaveBeenCalledTimes(1);
      expect(consult.mock.calls[0][0]).toMatchObject({ heard: null, opening: true, previousHeard: '' });
    });

    it('falls back with the unanswered callee line as the opening turn, told the reply was not heard', async () => {
      const manager = build('safe-read-only', openFast(fakeLive({ opening: true, unanswered: 'Halo?', unheard: true })));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.setState('call-1', 'answered');
      manager.fallBackToClassic('call-1', 'relay: no answer');
      expect(await manager.takeTurn('call-1', 1000)).toEqual({ state: 'ready', spoken: 'Dobrze, sprawdzę.' });
      expect(consult).toHaveBeenCalledTimes(1);
      expect(consult.mock.calls[0][0]).toMatchObject({ heard: 'Halo?', opening: true, previousHeard: '' });
    });

    it('changes nothing when the fallback repeats', async () => {
      const manager = build('safe-read-only', openFast(fakeLive({ unanswered: 'Halo?' })));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.fallBackToClassic('call-1', 'relay: no answer');
      expect(await manager.takeTurn('call-1', 1000)).toMatchObject({ state: 'ready' });
      const settled = manager.get('call-1');
      const lines = readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').length;
      expect(manager.fallBackToClassic('call-1', 'relay: again')).toEqual(settled);
      expect(manager.get('call-1').fallback?.reason).toBe('relay: no answer');
      expect(readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n')).toHaveLength(lines);
      expect(consult).toHaveBeenCalledTimes(1);
    });

    it('reaps a fast call that nobody asks about once the reaper time has passed', async () => {
      vi.useFakeTimers();
      try {
        const live = fakeLive();
        const manager = build('safe-read-only', openFast(live));
        await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
        clock = T0 + 600_001;
        vi.advanceTimersByTime(601_000);
        expect(store.load().get('call-1')).toMatchObject({ state: 'failed', failure: 'stale' });
        expect(live.closes).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('closes the live session when a final state is set after another writer has ended the call', async () => {
      const live = fakeLive();
      const manager = build('safe-read-only', openFast(live));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      store.save({ ...manager.get('call-1'), state: 'completed' });
      manager.setState('call-1', 'failed', { failure: 'busy' });
      expect(live.closes).toBe(1);
    });

    it('reaps a fast call only once its age is past the reaper time', async () => {
      vi.useFakeTimers();
      try {
        const live = fakeLive();
        const manager = build('safe-read-only', openFast(live));
        await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
        clock = T0 + 600_000;
        vi.advanceTimersByTime(600_000);
        expect(store.load().get('call-1')?.state).toBe('initiated');
        clock = T0 + 600_001;
        vi.advanceTimersByTime(1_000);
        expect(store.load().get('call-1')).toMatchObject({ state: 'failed', failure: 'stale' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not dial a call that its session ended before the session failed to open', async () => {
      const manager = build('safe-read-only', async () => {
        manager.setState('call-1', 'failed', { failure: 'stale' });
        throw new Error('boom');
      });
      const record = await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      expect(record).toMatchObject({ state: 'failed', failure: 'stale' });
      expect(provider.calls.size).toBe(0);
    });

    it('records the turns of a fast call and reports their count and times, with what the times leave out', async () => {
      const manager = build('safe-read-only', openFast(fakeLive()));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.recordTurn('call-1', [{ who: 'callee', text: 'Dzień dobry' }, { who: 'agent', text: 'Dobrze.' }], { firstTextMs: 700, firstSentMs: 1200, totalMs: 1500 });
      manager.recordTurn('call-1', [{ who: 'agent', text: 'Słucham.' }], { firstSentMs: 2000, totalMs: 2100 });
      manager.recordTurn('call-1', [], { totalMs: 900 });
      const report = formatCallReport(manager.get('call-1'));
      expect(report).toContain('Turns: 3. Time to first text sent: median 1.6 s, p95 2.0 s.\n');
      expect(report).toContain('Turn times end at the first text sent to the provider. They do not include speech recognition or the voice of the provider.\n');
      expect(manager.get('call-1').turns).toHaveLength(3);
    });

    it('reports the fallback reason of a call that moved to classic', async () => {
      const manager = build('safe-read-only', openFast(fakeLive()));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.fallBackToClassic('call-1', 'relay: no answer');
      expect(formatCallReport(manager.get('call-1'))).toContain(`Fallback: fast to classic at ${manager.get('call-1').fallback?.at}: relay: no answer.\n`);
    });

    it('shortens the last agent line of a fast call to what was heard before an interrupt', async () => {
      const manager = build('safe-read-only', openFast(fakeLive()));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      manager.recordTurn('call-1', [{ who: 'agent', text: 'Termin jest w czwartek o szesnastej.' }], { totalMs: 2000 });
      manager.trimLastLine('call-1', 'Termin jest w czwartek o szesnastej.', 'Termin jest w czwartek');
      expect(manager.get('call-1').transcript.map((line) => line.text)).toEqual(['Termin jest w czwartek']);
      manager.trimLastLine('call-1', 'Termin jest w czwartek', '');
      expect(manager.get('call-1').transcript).toEqual([]);
    });

    it('reports the failure of the live session, or that this process holds no session for a fast call', async () => {
      const manager = build('safe-read-only', openFast(fakeLive({}, 'claude exited with code 1')));
      await manager.initiate({ to: TO, task: TASK, mode: 'fast' });
      expect(manager.liveFailure('call-1')).toBe('claude exited with code 1');
      const elsewhere = build('safe-read-only');
      expect(elsewhere.liveFailure('call-1')).toBe('no live session in this process');
    });
  });

  describe('stream calls', () => {
    const TO = '+48500000000';
    const TASK = 'umów wizytę';
    const openLiveCall = (live: FakeLive) => vi.fn(async (_record: CallRecord): Promise<LiveCall> => live);

    it('gives the owner instructions to the turns of a call that fell back to classic', async () => {
      const manager = build('safe-read-only', openLiveCall(fakeLive()), () => 'Nie podawaj ceny.');
      await manager.initiate({ to: TO, task: TASK, mode: 'stream' });
      manager.fallBackToClassic('call-1', 'stream: the line to Deepgram closed');
      await manager.continueCall('call-1');
      expect(consult.mock.calls[0][0]).toMatchObject({ instructions: 'Nie podawaj ceny.' });
    });

    it('gives no instructions to a plain classic call, and does not read the file for it', async () => {
      const read = vi.fn(() => 'Nie podawaj ceny.');
      const manager = build('safe-read-only', undefined, read);
      await manager.initiate({ to: TO, task: TASK });
      await manager.continueCall('call-1');
      expect(consult.mock.calls[0][0].instructions).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
    });

    it('runs the turn without the instructions when the file cannot be read, keeps the call open, and reads again on the next turn', async () => {
      let readable = false;
      const read = () => {
        if (!readable) throw new Error('calls.json fastInstructionsFile /x cannot be read: ENOENT');
        return 'Nie podawaj ceny.';
      };
      const manager = build('safe-read-only', openLiveCall(fakeLive()), read);
      await manager.initiate({ to: TO, task: TASK, mode: 'stream' });
      manager.fallBackToClassic('call-1', 'stream: the line to Deepgram closed');
      expect(await manager.continueCall('call-1')).toBe('Dobrze, sprawdzę.');
      expect(consult.mock.calls[0][0].instructions).toBeUndefined();
      expect(manager.get('call-1')).toMatchObject({
        mode: 'classic',
        instructionsError: 'calls.json fastInstructionsFile /x cannot be read: ENOENT',
      });
      expect(manager.get('call-1').state).not.toBe('failed');
      readable = true;
      await manager.continueCall('call-1');
      expect(consult.mock.calls[1][0].instructions).toBe('Nie podawaj ceny.');
      expect(manager.get('call-1').instructionsError).toBeUndefined();
    });

    it('gives the provider the 660 s time limit for a stream call', async () => {
      const manager = build('safe-read-only', openLiveCall(fakeLive()));
      const initiate = vi.spyOn(provider, 'initiate');
      await manager.initiate({ to: TO, task: TASK, mode: 'stream' });
      expect(initiate.mock.calls[0][0]).toEqual({ callId: 'call-1', to: TO, from: '+48500000001', timeLimitSeconds: 660 });
    });

    it('gives the provider no time limit for a fast or a classic call', async () => {
      const fast = build('safe-read-only', openLiveCall(fakeLive()));
      const initiate = vi.spyOn(provider, 'initiate');
      await fast.initiate({ to: TO, task: TASK, mode: 'fast' });
      expect(initiate.mock.calls[0][0]).not.toHaveProperty('timeLimitSeconds');
      const classic = build();
      await classic.initiate({ to: TO, task: TASK });
      expect(initiate.mock.calls[1][0]).not.toHaveProperty('timeLimitSeconds');
    });

    it('records the owner line on a stream call and speaks it through its live session', async () => {
      const live = fakeLive();
      const manager = build('safe-read-only', openLiveCall(live));
      live.writer = manager;
      await manager.initiate({ to: TO, task: TASK, mode: 'stream' });
      manager.setState('call-1', 'answered');
      await manager.speak('call-1', 'Dzień dobry.');
      expect(live.said).toEqual(['Dzień dobry.']);
      expect(manager.get('call-1').transcript).toEqual([expect.objectContaining({ who: 'owner', text: 'Dzień dobry.' })]);
    });

    it('refuses agent lines and continue on a stream call, and runs no turn for it', async () => {
      const manager = build('safe-read-only', openLiveCall(fakeLive()));
      await manager.initiate({ to: TO, task: TASK, mode: 'stream' });
      await expect(manager.continueCall('call-1')).rejects.toThrow('is stream');
      await expect(manager.hear('call-1', 'Dzień dobry')).rejects.toThrow('is stream');
      expect(consult).not.toHaveBeenCalled();
    });

    it('falls back from stream to classic with the reason, dials without the time limit, and the report names stream', async () => {
      const reason = 'stream: OMC_FISH_API_KEY is not set in the environment';
      const manager = build('safe-read-only', vi.fn(async (): Promise<LiveCall> => { throw new Error(reason); }));
      const initiate = vi.spyOn(provider, 'initiate');
      const record = await manager.initiate({ to: TO, task: TASK, mode: 'stream' });
      expect(record).toMatchObject({ mode: 'classic', fallback: { from: 'stream', reason } });
      expect(initiate.mock.calls[0][0]).not.toHaveProperty('timeLimitSeconds');
      expect(formatCallReport(record)).toContain(`Fallback: stream to classic at ${record.fallback?.at}: ${reason}.\n`);
    });
  });
});
