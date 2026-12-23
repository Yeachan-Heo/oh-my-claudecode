import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  AGENT_YIELD_DIRS,
  removeEndingSessionAgentState,
  sweepAgentResults,
} from '../agent-result-retention.js';

const DAY_MS = 24 * 3600 * 1000;
const NOW = Date.parse('2026-12-19T12:00:00.000Z');

describe('subagent state directories: retention and the ending session', () => {
  let sessionsDir: string;

  beforeEach(() => {
    sessionsDir = mkdtempSync(join(tmpdir(), 'agent-state-retention-'));
  });

  afterEach(() => {
    rmSync(sessionsDir, { recursive: true, force: true });
  });

  function file(path: string, ageDays: number): void {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{}');
    const at = new Date(NOW - ageDays * DAY_MS);
    utimesSync(path, at, at);
  }

  it('removes old yields, declarations, owned-job records and their locks, keeps new ones, and drops empty directories', () => {
    file(join(sessionsDir, 'sess-a', 'agent-yields', 'old.json'), 30);
    file(join(sessionsDir, 'sess-a', 'agent-yields', 'old.json.mutation.lock'), 30);
    file(join(sessionsDir, 'sess-a', 'agent-declarations', 'old-pending.json'), 30);
    file(join(sessionsDir, 'sess-a', 'owned-jobs', 'new.json'), 1);

    const removed = sweepAgentResults(sessionsDir, 14, NOW, AGENT_YIELD_DIRS);

    expect(removed).toBe(3);
    expect(existsSync(join(sessionsDir, 'sess-a', 'agent-yields'))).toBe(false);
    expect(existsSync(join(sessionsDir, 'sess-a', 'agent-declarations'))).toBe(false);
    expect(existsSync(join(sessionsDir, 'sess-a', 'owned-jobs', 'new.json'))).toBe(true);
  });

  it('removes the three directories of the session that ends and leaves the other sessions alone', () => {
    file(join(sessionsDir, 'sess-end', 'agent-yields', 'a.json'), 0);
    file(join(sessionsDir, 'sess-end', 'agent-declarations', 'b.json'), 0);
    file(join(sessionsDir, 'sess-end', 'owned-jobs', 'c.json'), 0);
    file(join(sessionsDir, 'sess-end', 'agent-results', 'r.json'), 0);
    file(join(sessionsDir, 'sess-other', 'owned-jobs', 'd.json'), 0);

    expect(removeEndingSessionAgentState(sessionsDir, 'sess-end')).toBe(3);

    for (const dir of AGENT_YIELD_DIRS) expect(existsSync(join(sessionsDir, 'sess-end', dir))).toBe(false);
    expect(existsSync(join(sessionsDir, 'sess-end', 'agent-results', 'r.json'))).toBe(true);
    expect(existsSync(join(sessionsDir, 'sess-other', 'owned-jobs', 'd.json'))).toBe(true);
  });

  it('ignores a session id that is not a safe directory name', () => {
    file(join(sessionsDir, 'sess-a', 'owned-jobs', 'x.json'), 0);

    expect(removeEndingSessionAgentState(sessionsDir, '../sess-a')).toBe(0);
    expect(existsSync(join(sessionsDir, 'sess-a', 'owned-jobs', 'x.json'))).toBe(true);
  });
});
