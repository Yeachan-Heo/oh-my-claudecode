// Review fixes of the quota horizon: the session id of the host, the start-budget trim, and the record of a send that is written only by
// commit(), once per session.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildHorizon, quotaHorizonNote, sessionIdFromEnv } from '../../scripts/lib/quota-horizon.mjs';

const ENV = { OMC_QUOTA_HORIZON: '1' };
let omcRoot: string;

// A HUD statusline cache of one session at 78% of the five-hour window (tight).
function tightSession(sessionId: string): void {
  const dir = join(omcRoot, 'state', 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'hud-stdin-cache.json'), JSON.stringify({ rate_limits: { five_hour: { used_percentage: 78 } } }));
}

beforeEach(() => {
  omcRoot = mkdtempSync(join(tmpdir(), 'quota-review-'));
});

afterEach(() => {
  rmSync(omcRoot, { recursive: true, force: true });
});

describe('sessionIdFromEnv', () => {
  it('reads the session id the host sets in Bash commands', () => {
    expect(sessionIdFromEnv({ CLAUDE_CODE_SESSION_ID: 'abc-123' })).toBe('abc-123');
  });
});

describe('the packet within its budget', () => {
  it('drops the attention line before the next line when the packet is over 700 bytes', () => {
    // Critical posture, a week figure, a reset time and a 100-character core goal: the packet with all its optional lines is over 700 bytes.
    const now = Date.parse('2026-12-19T10:00:00Z');
    const id = (i: number) => `${'x'.repeat(30)}${String(i).padStart(10, '0')}`;
    const goals = [
      { id: 'G-active', status: 'in_progress', title: 'A'.repeat(90) },
      ...[1, 2, 3].map((i) => ({ id: id(i), status: 'failed' })),
      ...[4, 5, 6, 7, 8].map((i) => ({ id: id(i), status: 'pending' })),
    ];
    const snapshot = { fiveHourPct: 95, weekPct: 30, resetsAtMs: now + 42 * 60_000, source: 'hud' };
    const { text } = buildHorizon({ snapshot, goals, now });
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(700);
    expect(text).not.toContain('Attention:');
    expect(text).toContain('Next:');
  });
});

describe('quotaHorizonNote', () => {
  it('records the send only through commit, and then stays silent for the session', () => {
    tightSession('quota-session-a');
    const note = quotaHorizonNote({ omcRoot, sessionId: 'quota-session-a', env: ENV });
    expect(note?.text).toContain('[QUOTA HORIZON]');
    expect(quotaHorizonNote({ omcRoot, sessionId: 'quota-session-a', env: ENV })).not.toBeNull();
    note?.commit();
    expect(quotaHorizonNote({ omcRoot, sessionId: 'quota-session-a', env: ENV })).toBeNull();
  });

  it('sends the packet to a new session of the same project', () => {
    tightSession('quota-session-a');
    tightSession('quota-session-b');
    quotaHorizonNote({ omcRoot, sessionId: 'quota-session-a', env: ENV })?.commit();
    expect(quotaHorizonNote({ omcRoot, sessionId: 'quota-session-b', env: ENV })).not.toBeNull();
  });
});
