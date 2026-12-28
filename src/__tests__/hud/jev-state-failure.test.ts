import { afterEach, describe, expect, it, vi } from 'vitest';
import { readJevStateForHud } from '../../hud/omc-state.js';

// The read of the Jev state fails with a file error: the HUD must show nothing for Jev and must not throw.
vi.mock('../../hooks/jev/live-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/jev/live-state.js')>();
  return {
    ...actual,
    readJevLiveState: () => {
      throw Object.assign(new Error('ENOENT: no such file or directory, open breaker.json'), { code: 'ENOENT' });
    },
  };
});

const KEY = 'tsk-test-SECRET-KEY-4c1e9a57';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('readJevStateForHud when the read fails', () => {
  it('returns null instead of throwing', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/nonexistent/jev-hud-failure-test');
    const env = { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' };
    expect(() => readJevStateForHud(env, Date.now())).not.toThrow();
    expect(readJevStateForHud(env, Date.now())).toBeNull();
  });
});
