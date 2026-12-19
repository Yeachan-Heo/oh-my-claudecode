import { describe, expect, it } from 'vitest';
import {
  FIDELITY_TIERS,
  SandboxError,
  assertResumable,
  assertSnapshotRequest,
  isTierAchievable,
  scrubSandboxEnv,
  type SandboxHandle,
} from '../spi.js';

const running: SandboxHandle = { sandbox_id: 'sbx', provider_id: 'local_worktree', state: 'running' };
const paused: SandboxHandle = { ...running, state: 'paused' };

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof SandboxError ? error.code : 'not-a-sandbox-error';
  }
  return undefined;
}

describe('fidelity tiers', () => {
  it('lists the tiers from the least to the most faithful', () => {
    expect(FIDELITY_TIERS).toEqual([
      'filesystem_only',
      'filesystem_and_env',
      'process_tree_quiesced',
      'microvm_memory_exact',
    ]);
  });

  it('achieves a requested tier only at or below the provider peak', () => {
    expect(isTierAchievable('filesystem_only', 'filesystem_only')).toBe(true);
    expect(isTierAchievable('filesystem_only', 'filesystem_and_env')).toBe(true);
    expect(isTierAchievable('filesystem_and_env', 'filesystem_only')).toBe(false);
  });
});

describe('assertSnapshotRequest', () => {
  it('rejects a process-tier snapshot of a running sandbox (I1)', () => {
    expect(codeOf(() => assertSnapshotRequest(running, 'process_tree_quiesced', 'process_tree_quiesced')))
      .toBe('snapshot_requires_pause');
  });

  it('accepts a process-tier snapshot of a paused sandbox when the provider reaches the tier', () => {
    expect(codeOf(() => assertSnapshotRequest(paused, 'process_tree_quiesced', 'process_tree_quiesced')))
      .toBeUndefined();
  });

  it('reports fidelity_unavailable for a tier above what the provider reaches', () => {
    expect(codeOf(() => assertSnapshotRequest(paused, 'process_tree_quiesced', 'filesystem_and_env')))
      .toBe('fidelity_unavailable');
  });

  it('accepts a filesystem snapshot of a running sandbox', () => {
    expect(codeOf(() => assertSnapshotRequest(running, 'filesystem_only', 'filesystem_only'))).toBeUndefined();
  });
});

describe('assertResumable (I3)', () => {
  it('rejects resume of a running sandbox', () => {
    expect(codeOf(() => assertResumable(running))).toBe('resume_not_paused');
  });

  it('accepts resume of a paused sandbox', () => {
    expect(codeOf(() => assertResumable(paused))).toBeUndefined();
  });
});

describe('scrubSandboxEnv', () => {
  it('keeps only allowlisted variables and names the secret-like ones, never their values', () => {
    const env = {
      PATH: '/usr/bin',
      HOME: '/home/owner',
      LANG: 'C.UTF-8',
      UNRELATED: 'plain-value',
      OPENAI_API_KEY: 'value-one-xyz',
      GH_TOKEN: 'value-two-xyz',
      DB_PASSWORD: 'value-three-xyz',
      CLIENT_SECRET: 'value-four-xyz',
    };
    const result = scrubSandboxEnv(env);
    expect(result.child_env).toEqual({ PATH: '/usr/bin', HOME: '/home/owner', LANG: 'C.UTF-8' });
    expect(result.scrubbed_keys).toEqual(['CLIENT_SECRET', 'DB_PASSWORD', 'GH_TOKEN', 'OPENAI_API_KEY']);
    expect(JSON.stringify(result)).not.toContain('value-');
  });

  it('omits allowlisted variables that are not set', () => {
    expect(scrubSandboxEnv({ PATH: undefined }).child_env).toEqual({});
  });
});
