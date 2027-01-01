/**
 * The USD budget of a graph run: a run limit file set for this run changes the limit for the next check, and the budget
 * report tells the user how to continue the run.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GraphRunSpend, writeGraphBudgetReport } from '../graph.js';

const BUDGET_ENV = ['OMC_BUDGET_ENFORCE', 'OMC_RUN_BUDGET_USD'] as const;

let stateRoot = '';
const savedEnv: Record<string, string | undefined> = {};

function writeRunLimit(usd: number, mode = 'graph'): void {
  const record = { usd, mode, session_id: null, started_at: new Date().toISOString() };
  writeFileSync(join(stateRoot, 'state', 'run-limit.json'), `${JSON.stringify(record)}\n`);
}

describe('graph run USD budget', () => {
  beforeEach(() => {
    for (const key of BUDGET_ENV) savedEnv[key] = process.env[key];
    process.env.OMC_BUDGET_ENFORCE = 'hard';
    process.env.OMC_RUN_BUDGET_USD = '5';
    stateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-graph-budget-')));
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
  });

  afterEach(() => {
    for (const key of BUDGET_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(stateRoot, { recursive: true, force: true });
  });

  it('a limit lowered or raised while the run is live applies to the next agent node', () => {
    const startedAt = new Date().toISOString();
    const spend = new GraphRunSpend(stateRoot, startedAt, 3, () => {});
    expect(spend.exhausted()).toBe(false);

    // `omc budget usd 2` in another terminal, during the run.
    writeRunLimit(2);
    expect(spend.limitUsd).toBe(2);
    expect(spend.exhausted()).toBe(true);

    // The limit is raised again: the run may start nodes again.
    writeRunLimit(10);
    expect(spend.limitUsd).toBe(5);
    expect(spend.exhausted()).toBe(false);
    // The refusal happened and stays recorded for the report.
    expect(spend.wasRefused).toBe(true);
  });

  it('a limit of this run stays when a run limit file of another mode is written after the start', () => {
    const spend = new GraphRunSpend(stateRoot, new Date().toISOString(), 3, () => {});
    writeRunLimit(2);
    expect(spend.limitUsd).toBe(2);

    writeRunLimit(7, 'claude');
    expect(spend.limitUsd).toBe(2);
    expect(spend.exhausted()).toBe(true);
  });

  it('removing the run limit file clears its part of the limit, and the env limit remains', () => {
    const spend = new GraphRunSpend(stateRoot, new Date().toISOString(), 3, () => {});
    writeRunLimit(2);
    expect(spend.limitUsd).toBe(2);

    // `omc budget usd 0` removes the file.
    rmSync(join(stateRoot, 'state', 'run-limit.json'));
    expect(spend.limitUsd).toBe(5);
    expect(spend.exhausted()).toBe(false);
  });

  it('the budget report states the limit in force at the refusal, not a limit raised after it', () => {
    const spend = new GraphRunSpend(stateRoot, new Date().toISOString(), 3, () => {});
    writeRunLimit(2);
    expect(spend.exhausted()).toBe(true);

    writeRunLimit(10);
    expect(spend.limitUsd).toBe(5);
    writeGraphBudgetReport(stateRoot, 'run-1', spend);

    const report = readFileSync(join(stateRoot, 'state', 'budget-report.md'), 'utf8');
    expect(report).toContain('of 2 USD');
    expect(report).not.toContain('of 5 USD');
  });

  it('the budget report says to raise OMC_RUN_BUDGET_USD and use a new run_id, not omc budget usd', () => {
    const startedAt = new Date().toISOString();
    const spend = new GraphRunSpend(stateRoot, startedAt, 4.2, () => {});

    writeGraphBudgetReport(stateRoot, 'run-1', spend);

    const report = readFileSync(join(stateRoot, 'state', 'budget-report.md'), 'utf8');
    expect(report).not.toContain('omc budget usd');
    expect(report).not.toContain('same run id');
    expect(report).toContain('OMC_RUN_BUDGET_USD');
    expect(report).toContain('new run_id');
    expect(report).toContain('omc graph run');
  });
});
