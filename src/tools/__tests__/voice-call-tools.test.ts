import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IngressRequest } from '../../ingress/http.js';
import { readCallsConfig } from '../../voice/calls/config.js';
import { MockProvider } from '../../voice/calls/core.js';
import { createVoiceRuntime, type VoiceRuntime } from '../../voice/calls/runtime.js';
import { handleTwilioWebhook, twilioSignature } from '../../voice/calls/twilio.js';
import { buildOptInTools, optInInstructions } from '../opt-in-tools.js';
import { voiceCallHandler } from '../voice-call-tools.js';

const TWILIO_TOKEN = 'twilio-test-token';
const PUBLIC = 'https://voice.example.com';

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

    beforeEach(() => {
      twilio = createVoiceRuntime({
        config: readCallsConfig(join(root, 'no-calls.json')),
        env: {},
        stateDir: join(root, 'twilio-state'),
        provider: new MockProvider('twilio'),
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
