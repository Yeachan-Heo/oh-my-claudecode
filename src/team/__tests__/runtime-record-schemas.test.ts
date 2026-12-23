import { describe, expect, it } from 'vitest';
import { parseWorkerLaunchBinaryAttestationFailure } from '../runtime-record-schemas.generated.js';

function attestationFailureRecord(provider: unknown): Record<string, unknown> {
  return {
    schema_version: 1,
    attempt_id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
    nonce: '6e4ff95f-f3f5-4f1b-8f7e-2e0a3f1b2c3d',
    instance_id: '3c8a5f0e-9b1d-4e2a-8f6c-7d5b4a3e2f10',
    team_name: 'alpha',
    worker_name: 'worker-1',
    pane_id: '%3',
    provider,
    created_at: '2026-12-22T10:00:00.000Z',
    kind: 'worker_launch_binary_attestation_failed',
    error: 'worker_binary_attestation_failed:mycli:binary_replaced',
    authority_digest: 'a'.repeat(64),
    written_at: '2026-12-22T10:00:01.000Z',
  };
}

describe('parseWorkerLaunchBinaryAttestationFailure provider name', () => {
  it('accepts a failure record written for a custom provider such as mycli', () => {
    const parsed = parseWorkerLaunchBinaryAttestationFailure(attestationFailureRecord('mycli'));

    expect(parsed).not.toBeNull();
    expect(parsed?.provider).toBe('mycli');
  });

  it.each(['My_CLI', 'MyCli', '-mycli', 'mycli-name-longer-than-thirty-one', ''])(
    'rejects a provider name with an invalid shape: %j',
    (provider) => {
      expect(parseWorkerLaunchBinaryAttestationFailure(attestationFailureRecord(provider))).toBeNull();
    },
  );
});
