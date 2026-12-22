import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { budgetCommand } from '../../../cli/commands/budget.js';
import { decideBudgetPlanOf, readBudgetPlanOf, usageSummaryOf, writeBudgetPlanOf } from '../index.js';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

function stateRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-usage-feature-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'ultragoal'), { recursive: true });
  mkdirSync(join(dir, 'usage'), { recursive: true });
  return dir;
}

function writeLedger(root: string, events: Array<Record<string, unknown>>): void {
  writeFileSync(join(root, 'ultragoal', 'ledger.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + '\n');
}

function writeRows(root: string, session: string, rows: Array<Record<string, unknown>>): void {
  writeFileSync(join(root, 'usage', `${session}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

describe('usage summary of the ultragoal goals', () => {
  it('reports per-goal usage and duration and no message text', async () => {
    const root = stateRoot();
    writeLedger(root, [
      { ts: iso(NOW - 2 * 3600_000), event: 'goal_started', goalId: 'G001' },
      { ts: iso(NOW - 3600_000), event: 'goal_completed', goalId: 'G001' },
      { ts: iso(NOW - 3600_000), event: 'goal_started', goalId: 'G002' },
    ]);
    writeRows(root, 's1', [
      { ts: iso(NOW - 90 * 60_000), id: 'a', agent: 'main', model: 'm', input: 1000, output: 200, cacheCreation: 0, cacheRead: 0 },
      { ts: iso(NOW - 30 * 60_000), id: 'b', agent: 'main', model: 'm', input: 500, output: 100, cacheCreation: 0, cacheRead: 0 },
    ]);
    const summary = await usageSummaryOf(root, { nowMs: NOW });
    expect(summary.goals.G001.input).toBe(1000);
    expect(summary.goals.G002.input).toBe(500);
    expect(summary.goals.G001.durationMs).toBe(3600_000);
    expect(summary.goals.G001.costUsd).toBeNull();
    expect(summary.total.output).toBe(300);
    expect(JSON.stringify(summary)).not.toMatch(/prompt|content/);
  });

  it('prices the rows from OMC_PRICING_FILE when a file is given', async () => {
    const root = stateRoot();
    const pricing = join(root, 'prices.json');
    writeFileSync(pricing, JSON.stringify({ m: { input: 3, output: 15 } }));
    writeLedger(root, [{ ts: iso(NOW - 3600_000), event: 'goal_started', goalId: 'G001' }]);
    writeRows(root, 's1', [{ ts: iso(NOW - 60_000), id: 'a', agent: 'main', model: 'm', input: 1_000_000, output: 100_000, cacheCreation: 0, cacheRead: 0 }]);
    const summary = await usageSummaryOf(root, { pricingFile: pricing, nowMs: NOW });
    expect(summary.goals.G001.costUsd).toBeCloseTo(4.5, 10);
    expect(summary.goals.G001.costPartial).toBe(false);
  });
});

describe('budget plan through the feature module and the command', () => {
  it('rejects shares above 1 in the command with exit code 2 and writes no plan', async () => {
    const root = stateRoot();
    const previous = process.cwd();
    process.chdir(root);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const program = new Command();
      program.exitOverride();
      budgetCommand(program);
      await program.parseAsync(['budget', 'plan', '--total', '1000', '--goal', 'G001=0.5', '--goal', 'G002=0.7'], { from: 'user' });
      expect(process.exitCode).toBe(2);
      expect(errorSpy.mock.calls[0][0]).toContain('above 1');
      expect(await readBudgetPlanOf(join(root, '.omc'))).toBeNull();
    } finally {
      process.chdir(previous);
      errorSpy.mockRestore();
    }
  });

  it('rejects a plan without a goal share in the command and writes no plan', async () => {
    const root = stateRoot();
    const previous = process.cwd();
    process.chdir(root);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const program = new Command();
      program.exitOverride();
      budgetCommand(program);
      await program.parseAsync(['budget', 'plan', '--total', '1000'], { from: 'user' });
      expect(process.exitCode).toBe(2);
      expect(errorSpy.mock.calls[0][0]).toContain('a plan needs at least one --goal');
      expect(await readBudgetPlanOf(join(root, '.omc'))).toBeNull();
    } finally {
      process.chdir(previous);
      errorSpy.mockRestore();
    }
  });

  it('accepts a paused plan without a goal share', async () => {
    const root = stateRoot();
    const previous = process.cwd();
    process.chdir(root);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const program = new Command();
      program.exitOverride();
      budgetCommand(program);
      await program.parseAsync(['budget', 'plan', '--total', '1000', '--paused'], { from: 'user' });
      expect(process.exitCode).toBeUndefined();
      expect(logSpy.mock.calls[0][0]).toContain('"ok": true');
    } finally {
      process.chdir(previous);
      logSpy.mockRestore();
    }
  });

  it('decides throttled once the running goal share is spent', async () => {
    const root = stateRoot();
    writeLedger(root, [{ ts: iso(NOW - 2 * 3600_000), event: 'goal_started', goalId: 'G001' }]);
    writeRows(root, 's1', [{ ts: iso(NOW - 3600_000), id: 'a', agent: 'main', model: 'm', input: 600, output: 0, cacheCreation: 0, cacheRead: 0 }]);
    await writeBudgetPlanOf(root, { total: 1000, goals: { G001: 0.5, G002: 0.5 }, nowMs: NOW - 3 * 3600_000 });
    expect(await decideBudgetPlanOf(root, NOW)).toMatchObject({ decision: 'throttled', reason: 'goal_share_spent', remaining: 0 });
    expect(readFileSync(join(root, 'state', 'budget', 'plan.json'), 'utf8')).toContain('"total": 1000');
  });
});
