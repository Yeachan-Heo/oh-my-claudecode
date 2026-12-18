/**
 * Retention of saved subagent results (OMC_AGENT_RESULT=1): SessionEnd removes the results older than
 * OMC_AGENT_RESULT_RETENTION_DAYS in every session, and the directories they leave empty.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentResultRetentionDays } from '../agent-result-retention.js';
import { cleanupTransientState } from '../index.js';

const DAY_MS = 24 * 3600 * 1000;
const SAVED = {
  switch: process.env.OMC_AGENT_RESULT,
  days: process.env.OMC_AGENT_RESULT_RETENTION_DAYS,
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
};

describe('saved agent results: retention at SessionEnd', () => {
  let base: string;
  let omc: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agent-result-retention-'));
    // A directory outside git resolves its state under the home directory, so the home is the project here.
    process.env.HOME = base;
    process.env.USERPROFILE = base;
    omc = join(base, '.omc');
    mkdirSync(join(omc, 'state', 'sessions'), { recursive: true });
    process.env.OMC_AGENT_RESULT = '1';
    delete process.env.OMC_AGENT_RESULT_RETENTION_DAYS;
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    if (SAVED.switch === undefined) delete process.env.OMC_AGENT_RESULT;
    else process.env.OMC_AGENT_RESULT = SAVED.switch;
    if (SAVED.days === undefined) delete process.env.OMC_AGENT_RESULT_RETENTION_DAYS;
    else process.env.OMC_AGENT_RESULT_RETENTION_DAYS = SAVED.days;
    if (SAVED.home === undefined) delete process.env.HOME;
    else process.env.HOME = SAVED.home;
    if (SAVED.userProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = SAVED.userProfile;
  });

  // Writes a saved result whose modification time is `ageDays` days old.
  const put = (session: string, agentId: string, ageDays: number) => {
    const dir = join(omc, 'state', 'sessions', session, 'agent-results');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${agentId}.json`);
    writeFileSync(file, '{"text":"report"}', 'utf8');
    const when = (Date.now() - ageDays * DAY_MS) / 1000;
    utimesSync(file, when, when);
    return file;
  };

  it('removes a result older than 14 days and keeps one from 1 day ago', () => {
    const old = put('sess-a', 'ag-old', 15);
    const fresh = put('sess-a', 'ag-new', 1);
    cleanupTransientState(base);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('removes the directories a sweep leaves empty, so the session directory goes too', () => {
    put('sess-b', 'ag-old', 20);
    cleanupTransientState(base);
    expect(existsSync(join(omc, 'state', 'sessions', 'sess-b', 'agent-results'))).toBe(false);
    expect(existsSync(join(omc, 'state', 'sessions', 'sess-b'))).toBe(false);
  });

  it('keeps a session directory that still holds other state', () => {
    put('sess-c', 'ag-old', 20);
    const state = join(omc, 'state', 'sessions', 'sess-c', 'subagent-tracking-state.json');
    writeFileSync(state, '{}', 'utf8');
    cleanupTransientState(base);
    expect(existsSync(state)).toBe(true);
    expect(existsSync(join(omc, 'state', 'sessions', 'sess-c', 'agent-results'))).toBe(false);
  });

  it('removes nothing without OMC_AGENT_RESULT=1', () => {
    delete process.env.OMC_AGENT_RESULT;
    const old = put('sess-d', 'ag-old', 30);
    cleanupTransientState(base);
    expect(existsSync(old)).toBe(true);
  });

  it('takes the retention from OMC_AGENT_RESULT_RETENTION_DAYS, and 0 keeps everything', () => {
    const kept = put('sess-e', 'ag-15', 15);
    process.env.OMC_AGENT_RESULT_RETENTION_DAYS = '30';
    cleanupTransientState(base);
    expect(existsSync(kept)).toBe(true);

    process.env.OMC_AGENT_RESULT_RETENTION_DAYS = '0';
    cleanupTransientState(base);
    expect(existsSync(kept)).toBe(true);
  });
});

describe('agentResultRetentionDays', () => {
  it('is 14 unless the variable is a whole number of days from 1 to 99999; any other value keeps everything', () => {
    expect(agentResultRetentionDays({})).toBe(14);
    expect(agentResultRetentionDays({ OMC_AGENT_RESULT_RETENTION_DAYS: '' })).toBe(14);
    expect(agentResultRetentionDays({ OMC_AGENT_RESULT_RETENTION_DAYS: ' 3 ' })).toBe(3);
    expect(agentResultRetentionDays({ OMC_AGENT_RESULT_RETENTION_DAYS: '0' })).toBe(0);
    expect(agentResultRetentionDays({ OMC_AGENT_RESULT_RETENTION_DAYS: '-2' })).toBe(0);
    expect(agentResultRetentionDays({ OMC_AGENT_RESULT_RETENTION_DAYS: '1e3' })).toBe(0);
    expect(agentResultRetentionDays({ OMC_AGENT_RESULT_RETENTION_DAYS: '100000' })).toBe(0);
  });
});
