import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { horizonSessionId } from '../artifacts.js';

// The session variables a Bash command of the host can carry, and OMC_SESSION_ID.
const KEYS = ['OMC_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID'] as const;
const saved = new Map(KEYS.map((key) => [key, process.env[key]]));

function setEnv(values: Partial<Record<(typeof KEYS)[number], string>>): void {
  for (const key of KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
}

beforeEach(() => setEnv({}));

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('horizonSessionId', () => {
  // The hooks name the quota cache with the host's session id; the CLI must read the same one, even when OMC_SESSION_ID differs.
  it('reads the host session of the Bash command before OMC_SESSION_ID', () => {
    setEnv({ OMC_SESSION_ID: 'work-a', CLAUDE_CODE_SESSION_ID: 'abc123' });
    expect(horizonSessionId()).toBe('abc123');
  });

  it('falls back to OMC_SESSION_ID when the host did not set a session', () => {
    setEnv({ OMC_SESSION_ID: 'work-a' });
    expect(horizonSessionId()).toBe('work-a');
  });

  it('is empty when neither is set', () => {
    expect(horizonSessionId()).toBe('');
  });
});
