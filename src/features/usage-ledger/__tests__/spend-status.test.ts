import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { budgetCommand } from '../../../cli/commands/budget.js';

const NOW = Date.now();
const SPEND_ENV = ['OMC_SPEND_CEILING_TOKENS', 'OMC_SPEND_CEILING_USD', 'OMC_SPEND_WINDOW', 'OMC_SPEND_MODE', 'OMC_SPEND_LAUNCH_BOUND_TOKENS'] as const;

function workspace(tokens: number): string {
  const dir = mkdtempSync(join(homedir(), 'omc-spend-status-'));
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  if (tokens > 0) {
    mkdirSync(join(dir, '.omc', 'usage'), { recursive: true });
    const row = {
      ts: new Date(NOW - 60 * 60 * 1000).toISOString(),
      id: 'seed-1',
      agent: 'main',
      model: 'm-x',
      input: tokens,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0,
    };
    writeFileSync(join(dir, '.omc', 'usage', 'sess-status.jsonl'), `${JSON.stringify(row)}\n`);
  }
  return dir;
}

describe('omc budget status: spend ceiling block', () => {
  const originalCwd = process.cwd();
  const dirs: string[] = [];

  afterEach(() => {
    process.chdir(originalCwd);
    for (const key of SPEND_ENV) delete process.env[key];
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  async function status(tokens: number, env: Record<string, string>): Promise<Record<string, unknown>> {
    const dir = workspace(tokens);
    dirs.push(dir);
    process.chdir(dir);
    for (const key of SPEND_ENV) delete process.env[key];
    Object.assign(process.env, env);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    budgetCommand(program);
    await program.parseAsync(['budget', 'status', '--json'], { from: 'user' });
    return JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
  }

  it('reports the ceiling, window, observed spend, reservations and headroom', async () => {
    const out = await status(900000, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '50000' });
    expect(out.spend_ceiling).toEqual({
      unit: 'tokens',
      ceiling: 1000000,
      window: '24h',
      mode: 'soft',
      observed: 900000,
      reserved: 0,
      headroom: 100000,
    });
  });

  it('reports the 7 day window when asked for it', async () => {
    const out = await status(900000, { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_WINDOW: '7d' });
    expect(out.spend_ceiling).toMatchObject({ window: '7d', observed: 900000 });
  });

  it('reports null without a ceiling', async () => {
    const out = await status(900000, {});
    expect(out).toEqual({ plan: null, spend_ceiling: null });
  });

  it('reports the measurement error instead of a number when a ledger file cannot be read', async () => {
    const dir = workspace(0);
    dirs.push(dir);
    // The ledger file is a folder: it cannot be read, so the measurement is an error. A damaged line is skipped, not an error.
    mkdirSync(join(dir, '.omc', 'usage', 'sess-status.jsonl'), { recursive: true });
    process.chdir(dir);
    Object.assign(process.env, { OMC_SPEND_CEILING_TOKENS: '1000000' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    budgetCommand(program);
    await program.parseAsync(['budget', 'status', '--json'], { from: 'user' });
    const out = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(out.spend_ceiling).toMatchObject({ unit: 'tokens', ceiling: 1000000, error: 'spend_measurement_unreadable' });
  });
});
