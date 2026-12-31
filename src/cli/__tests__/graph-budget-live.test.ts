/**
 * The USD budget of a graph run: the limit is read on every check, and the budget report tells the user
 * how to continue the run.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GraphRunSpend, writeGraphBudgetReport } from '../graph.js';

const BUDGET_ENV = ['OMC_BUDGET_ENFORCE', 'OMC_RUN_BUDGET_USD'] as const;

let stateRoot = '';
const savedEnv: Record<string, string | undefined> = {};

function writeRunLimit(usd: number): void {
  const record = { usd, mode: 'graph', session_id: null, started_at: new Date().toISOString() };
  writeFileSync(join(stateRoot, 'state', 'run-limit.json'), `${JSON.stringify(record)}\n`);
}

describe('graph run USD budget', () => {
  beforeEach(() => {
    for (const key of BUDGET_ENV) savedEnv[key] = process.env[key];
    process.env.OMC_BUDGET_ENFORCE = 'hard';
    process.env.OMC_RUN_BUDGET_USD = '5';
    stateRoot = realpathSync(mkdtempSync(join(tmpdir(), 'omc-graph-budget-')));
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
