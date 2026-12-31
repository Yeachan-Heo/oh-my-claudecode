import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runnerEnvironment, type ActionRunContext } from '../action-runner.js';
import { workerEnvironment } from '../worker.js';

const SAVED_ENV = new Map(['HOME', 'USERPROFILE', 'OMC_AGENT_RESULT', 'OMC_AGENT_RESULT_RETENTION_DAYS'].map((key) => [key, process.env[key]] as const));

describe('subagent result settings reach the session-end cleanup of a plugin install', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agent-result-env-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_AGENT_RESULT = '1';
    process.env.OMC_AGENT_RESULT_RETENTION_DAYS = '90';
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    for (const [key, value] of SAVED_ENV) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('passes OMC_AGENT_RESULT and OMC_AGENT_RESULT_RETENTION_DAYS to the worker and to the foreground-cleanup runner', () => {
    const expected = { OMC_AGENT_RESULT: '1', OMC_AGENT_RESULT_RETENTION_DAYS: '90' };
    const context = { actionName: 'foreground-cleanup' } as unknown as ActionRunContext;

    expect(workerEnvironment()).toMatchObject(expected);
    expect(runnerEnvironment(context)).toMatchObject(expected);
  });
});
