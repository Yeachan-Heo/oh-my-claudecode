import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { sessionSummarySpawnDue } from '../../hud/index.js';
import type { SessionSummaryState } from '../../hud/elements/session-summary.js';

const SESSION = 'hud-off-record';
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-hud-off-record-'));
  vi.stubEnv('OMC_OFF_RECORD', '1');
  vi.stubEnv('OMC_JEV_LOG_DIR', join(dir, 'jev-logs'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function summaryAgedSeconds(seconds: number): SessionSummaryState {
  return { summary: 'cached', turnCount: 10, generatedAt: new Date(Date.now() - seconds * 1000).toISOString() };
}

describe('HUD session summary gate (off-record)', () => {
  it('spawns no session summary for an off-record session, whether the cache is absent or stale', () => {
    setOffRecord({ sessionId: SESSION, offRecord: true });

    expect(sessionSummarySpawnDue(SESSION, null, Date.now())).toBe(false);
    expect(sessionSummarySpawnDue(SESSION, summaryAgedSeconds(120), Date.now())).toBe(false);
  });

  it('control: the same session on record spawns when the cache is absent or older than 60 seconds', () => {
    setOffRecord({ sessionId: SESSION, offRecord: false });

    expect(sessionSummarySpawnDue(SESSION, null, Date.now())).toBe(true);
    expect(sessionSummarySpawnDue(SESSION, summaryAgedSeconds(120), Date.now())).toBe(true);
    expect(sessionSummarySpawnDue(SESSION, summaryAgedSeconds(5), Date.now())).toBe(false);
  });
});
