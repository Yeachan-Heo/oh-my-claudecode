import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getAggregatedStats,
  initAutoInvoke,
  loadInvocationHistory,
  saveInvocationHistory,
} from '../auto-invoke.js';

const INVOCATION = {
  skillId: 'ralph',
  skillName: 'ralph',
  timestamp: 1,
  confidence: 90,
  prompt: 'p',
  wasSuccessful: true,
  feedbackScore: null,
};

let root = '';
let historyDir = '';
let savedOmcHome: string | undefined;
let savedHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'auto-invoke-history-test-'));
  savedOmcHome = process.env.OMC_HOME;
  savedHome = process.env.HOME;
  process.env.OMC_HOME = join(root, 'omc');
  process.env.HOME = join(root, 'home');
  historyDir = join(root, 'omc', 'state', 'analytics', 'invocations');
  mkdirSync(historyDir, { recursive: true });
});

afterEach(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

describe('invocation history session ids', () => {
  it('does not write history outside the invocations directory for a traversal id', async () => {
    await saveInvocationHistory(initAutoInvoke('../../escaped'));

    expect(existsSync(join(root, 'omc', 'state', 'escaped.json'))).toBe(false);
  });

  it('does not read a file outside the invocations directory for a traversal id', () => {
    writeFileSync(
      join(root, 'omc', 'state', 'escaped.json'),
      JSON.stringify({ sessionId: 'escaped', config: {}, invocations: [INVOCATION] }),
    );

    expect(loadInvocationHistory('../../escaped')).toBeNull();
  });

  it('still saves and loads a plain session id', async () => {
    await saveInvocationHistory(initAutoInvoke('session-1'));

    expect(loadInvocationHistory('session-1')?.sessionId).toBe('session-1');
  });
});

describe('getAggregatedStats with a bad history file', () => {
  it('still counts the valid sessions when one file is corrupt or has no invocations array', () => {
    writeFileSync(
      join(historyDir, 'good-session.json'),
      JSON.stringify({ sessionId: 'good-session', config: {}, invocations: [INVOCATION, INVOCATION] }),
    );
    writeFileSync(join(historyDir, 'corrupt.json'), '{not valid json');
    writeFileSync(join(historyDir, 'empty.json'), '{}');

    const stats = getAggregatedStats();

    expect(stats.totalSessions).toBe(1);
    expect(stats.totalInvocations).toBe(2);
    expect(stats.topSkills[0]?.count).toBe(2);
  });

  it('skips a file with a null or non-object invocation record instead of zeroing the stats', () => {
    writeFileSync(
      join(historyDir, 'good-session.json'),
      JSON.stringify({ sessionId: 'good-session', config: {}, invocations: [INVOCATION, INVOCATION] }),
    );
    writeFileSync(
      join(historyDir, 'null-record.json'),
      JSON.stringify({ sessionId: 'null-record', config: {}, invocations: [null] }),
    );

    const stats = getAggregatedStats();

    expect(stats.totalSessions).toBe(1);
    expect(stats.totalInvocations).toBe(2);
    expect(stats.topSkills[0]?.count).toBe(2);
  });
});
