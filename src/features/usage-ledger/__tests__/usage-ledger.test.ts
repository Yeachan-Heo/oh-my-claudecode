import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-usage-feature-')));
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

  it('prices a known Anthropic model from the bundled table when no pricing file is given', async () => {
    const root = stateRoot();
    writeLedger(root, [{ ts: iso(NOW - 3600_000), event: 'goal_started', goalId: 'G001' }]);
    writeRows(root, 's1', [{ ts: iso(NOW - 60_000), id: 'a', agent: 'main', model: 'claude-sonnet-4-6-20260101', input: 1_000_000, output: 0, cacheCreation: 0, cacheRead: 0 }]);
    const summary = await usageSummaryOf(root, { nowMs: NOW });
    expect(summary.goals.G001.costUsd).toBeCloseTo(3, 10);
    expect(summary.goals.G001.costPartial).toBe(false);
  });

  it('keeps the cost null for a row without tokens, so it does not make the cost partial', async () => {
    const root = stateRoot();
    writeLedger(root, [{ ts: iso(NOW - 3600_000), event: 'goal_started', goalId: 'G001' }]);
    writeRows(root, 's1', [{ ts: iso(NOW - 60_000), id: 'a', agent: 'main', model: '<synthetic>', input: 0, output: 0, cacheCreation: 0, cacheRead: 0 }]);
    const summary = await usageSummaryOf(root, { nowMs: NOW });
    expect(summary.goals.G001.messages).toBe(1);
    expect(summary.goals.G001.costUsd).toBeNull();
    expect(summary.goals.G001.costPartial).toBe(false);
  });

  it('adds a row without tokens to a priced goal at no cost, leaving the cost of the priced row', async () => {
    const root = stateRoot();
    const pricing = join(root, 'prices.json');
    writeFileSync(pricing, JSON.stringify({ m: { input: 3, output: 15 } }));
    writeLedger(root, [{ ts: iso(NOW - 3600_000), event: 'goal_started', goalId: 'G001' }]);
    writeRows(root, 's1', [
      { ts: iso(NOW - 120_000), id: 'a', agent: 'main', model: 'm', input: 1_000_000, output: 0, cacheCreation: 0, cacheRead: 0 },
      { ts: iso(NOW - 60_000), id: 'b', agent: 'main', model: '<synthetic>', input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
    ]);
    const summary = await usageSummaryOf(root, { pricingFile: pricing, nowMs: NOW });
    expect(summary.goals.G001.messages).toBe(2);
    expect(summary.goals.G001.costUsd).toBeCloseTo(3, 10);
    expect(summary.goals.G001.costPartial).toBe(false);
  });

  it('keeps the cost partial for a model without a price that has tokens', async () => {
    const root = stateRoot();
    writeLedger(root, [{ ts: iso(NOW - 3600_000), event: 'goal_started', goalId: 'G001' }]);
    writeRows(root, 's1', [{ ts: iso(NOW - 60_000), id: 'a', agent: 'main', model: 'unpriced-model', input: 100, output: 0, cacheCreation: 0, cacheRead: 0 }]);
    const summary = await usageSummaryOf(root, { nowMs: NOW });
    expect(summary.goals.G001.costUsd).toBeNull();
    expect(summary.goals.G001.costPartial).toBe(true);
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

describe('budget command from the project root and from a subdirectory', () => {
  function repo(): { top: string; sub: string } {
    const top = mkdtempSync(join(tmpdir(), 'omc-budget-repo-'));
    dirs.push(top);
    execFileSync('git', ['init', '-q'], { cwd: top, stdio: 'ignore' });
    const sub = join(top, 'pkg', 'api');
    mkdirSync(sub, { recursive: true });
    return { top, sub };
  }

  async function budget(cwd: string, args: string[]): Promise<string> {
    const previous = process.cwd();
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      logs.push(String(line));
    });
    process.chdir(cwd);
    try {
      const program = new Command();
      program.exitOverride();
      budgetCommand(program);
      await program.parseAsync(['budget', ...args], { from: 'user' });
      return logs.join('\n');
    } finally {
      process.chdir(previous);
      logSpy.mockRestore();
    }
  }

  for (const withStateDir of [false, true]) {
    it(`reads the same plan from the root and from a subdirectory (OMC_STATE_DIR ${withStateDir ? 'set' : 'unset'})`, async () => {
      const { top, sub } = repo();
      const central = mkdtempSync(join(tmpdir(), 'omc-budget-central-'));
      dirs.push(central);
      vi.stubEnv('OMC_STATE_DIR', withStateDir ? central : '');
      try {
        await budget(top, ['plan', '--total', '1000', '--goal', 'G001=0.5']);
        expect(JSON.parse(await budget(sub, ['status', '--json'])).plan).toMatchObject({ total: 1000 });
        expect(JSON.parse(await budget(sub, ['should-run', '--json']))).toEqual(JSON.parse(await budget(top, ['should-run', '--json'])));
        await budget(sub, ['plan', '--total', '2000', '--goal', 'G001=0.5']);
        expect(JSON.parse(await budget(top, ['status', '--json'])).plan).toMatchObject({ total: 2000 });
        expect(existsSync(join(sub, '.omc'))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  }
});
