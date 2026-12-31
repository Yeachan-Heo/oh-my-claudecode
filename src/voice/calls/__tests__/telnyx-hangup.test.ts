import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CallManager, CallStore, MockProvider, type CallState } from '../core.js';
import { handleTelnyxWebhook } from '../telnyx.js';

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const NOW_SECONDS = Math.floor(NOW / 1000);

describe('Telnyx hangup event', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-telnyx-hangup-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each<[CallState, string | undefined, CallState, string | undefined]>([
    // A leg that never connected: busy, rejected, or no cause given by the provider.
    ['initiated', 'user_busy', 'failed', 'provider: user_busy'],
    ['ringing', 'call_rejected', 'failed', 'provider: call_rejected'],
    ['initiated', undefined, 'failed', 'provider: unknown'],
    // A leg that was answered ends the call as completed, whatever the cause.
    ['answered', 'normal_clearing', 'completed', undefined],
  ])(
    'a call in state %s with cause %s ends as %s',
    async (state, cause, expectedState, expectedFailure) => {
      const pair = generateKeyPairSync('ed25519');
      const publicKey = (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('base64');
      const manager = new CallManager({
        provider: new MockProvider('telnyx'),
        store: new CallStore(join(root, 'calls.jsonl')),
        defaultPolicy: 'safe-read-only',
        staleCallReaperSeconds: 600,
        consult: async () => '',
        now: () => NOW,
        newId: () => 'call-1',
      });
      // The mock names the call control ID it returns from initiate; the hangup must carry that same ID.
      await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
      if (state !== 'initiated') manager.setState('call-1', state, { providerCallId: 'mock-call-1' });
      expect(manager.get('call-1').state).toBe(state);

      const payload = { call_control_id: 'mock-call-1', ...(cause === undefined ? {} : { hangup_cause: cause }) };
      const hangup = JSON.stringify({ data: { event_type: 'call.hangup', payload } });
      const timestamp = String(NOW_SECONDS);
      const headers = {
        'telnyx-timestamp': timestamp,
        'telnyx-signature-ed25519': sign(null, Buffer.from(`${timestamp}|${hangup}`), pair.privateKey).toString('base64'),
      };
      const deps = { manager, publicKey, language: 'pl-PL', now: () => NOW };

      const result = await handleTelnyxWebhook(deps, { target: '/voice/telnyx?callId=call-1', headers }, hangup);
      expect(result).toEqual({ status: 200 });
      const record = manager.get('call-1');
      expect(record.state).toBe(expectedState);
      expect(record.hungUp).toBe(true);
      if (expectedFailure === undefined) expect(record.failure).toBeUndefined();
      else expect(record.failure).toBe(expectedFailure);
    },
  );
});
