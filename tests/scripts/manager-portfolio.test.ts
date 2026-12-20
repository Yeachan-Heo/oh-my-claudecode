import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPortfolio } from '../../skills/manager/scripts/portfolio.mjs';
import { defaultWindow, nextWindow } from '../../skills/manager/scripts/window.mjs';

const REPORT_CLI = fileURLToPath(new URL('../../skills/manager/scripts/report.mjs', import.meta.url));
const MANAGER_SCRIPTS = fileURLToPath(new URL('../../skills/manager/scripts/', import.meta.url));
const STATE_ROOT = fileURLToPath(new URL('../../scripts/lib/state-root.mjs', import.meta.url));
const WINDOWS_SEARCH = fileURLToPath(new URL('../../scripts/lib/windows-search.mjs', import.meta.url));

function writeLedger(root: string, planId: string, lines: unknown[]): void {
  const dir = join(root, '.omc', 'ultragoal', 'plans', planId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ledger.jsonl'), lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
}

describe('manager portfolio', () => {
  let work: string;
  let rootWithPlan: string;
  let rootWithoutOmc: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'omc-manager-'));
    rootWithPlan = join(work, 'alpha');
    rootWithoutOmc = join(work, 'beta');
    mkdirSync(rootWithPlan, { recursive: true });
    mkdirSync(rootWithoutOmc, { recursive: true });
    writeLedger(rootWithPlan, 'p1', [
      { ts: '2026-12-16T22:59:00.000Z', event: 'goal_started', goalId: 'G001' },
      { ts: '2026-12-16T23:30:00.000Z', event: 'goal_started', goalId: 'G001' },
      { ts: '2026-12-17T12:00:00.000Z', event: 'goal_completed', goalId: 'G001', status: 'complete' },
      { ts: '2026-12-17T23:00:00.000Z', event: 'goal_completed', goalId: 'G002', status: 'complete' },
    ]);
  });

  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it('counts plans per root and gaps the root without .omc', async () => {
    const calls: string[] = [];
    const inventory = async (root: string) => {
      calls.push(root);
      return { total: 3, complete: 1, inProgress: 1, pending: 1, unreadable: 0 };
    };
    const portfolio = await readPortfolio({
      roots: [rootWithPlan, rootWithoutOmc],
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      inventory,
    });
    expect(calls).toEqual([rootWithPlan]);
    expect(portfolio.roots).toHaveLength(1);
    expect(portfolio.roots[0]).toMatchObject({
      root: rootWithPlan, total: 3, complete: 1, inProgress: 1, pending: 1, windowEvents: 2,
    });
    expect(portfolio.coverageGaps).toEqual([{ root: rootWithoutOmc, reason: 'no_omc_dir' }]);
  });

  it('reports unreadable plans as a coverage gap, not as lack of progress', async () => {
    const portfolio = await readPortfolio({
      roots: [rootWithPlan],
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      inventory: async () => ({ total: 2, complete: 1, inProgress: 0, pending: 0, unreadable: 1 }),
    });
    expect(portfolio.coverageGaps).toContainEqual({ root: rootWithPlan, reason: 'plans_unreadable', count: 1 });
  });

  it('refuses with inventory_unavailable when the inventory module cannot be loaded', async () => {
    const saved = { claude: process.env.CLAUDE_PLUGIN_ROOT, omc: process.env.OMC_PLUGIN_ROOT };
    delete process.env.CLAUDE_PLUGIN_ROOT;
    process.env.OMC_PLUGIN_ROOT = join(work, 'no-dist');
    try {
      await expect(readPortfolio({
        roots: [rootWithPlan],
        window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      })).rejects.toMatchObject({ code: 'inventory_unavailable' });
    } finally {
      if (saved.claude === undefined) delete process.env.CLAUDE_PLUGIN_ROOT; else process.env.CLAUDE_PLUGIN_ROOT = saved.claude;
      if (saved.omc === undefined) delete process.env.OMC_PLUGIN_ROOT; else process.env.OMC_PLUGIN_ROOT = saved.omc;
    }
  });

  it('finds the plan inventory beside the script when neither plugin root variable is set, as in a Bash call from a skill', () => {
    // A copy outside the repo: its package name cannot resolve to this checkout, so only the script's own dist is left.
    const plugin = join(work, 'plugin');
    const scripts = join(plugin, 'skills', 'manager', 'scripts');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(join(plugin, 'scripts', 'lib'), { recursive: true });
    mkdirSync(join(plugin, 'dist', 'features', 'boulder-state'), { recursive: true });
    for (const file of ['report.mjs', 'portfolio.mjs', 'window.mjs']) copyFileSync(join(MANAGER_SCRIPTS, file), join(scripts, file));
    copyFileSync(STATE_ROOT, join(plugin, 'scripts', 'lib', 'state-root.mjs'));
    copyFileSync(WINDOWS_SEARCH, join(plugin, 'scripts', 'lib', 'windows-search.mjs'));
    writeFileSync(
      join(plugin, 'dist', 'features', 'boulder-state', 'inventory.js'),
      'export async function listPlanInventory() {\n  return { total: 1, complete: 0, inProgress: 0, pending: 1, unreadable: 0 };\n}\n',
    );
    const env = { ...process.env, HOME: work };
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.OMC_PLUGIN_ROOT;
    const result = spawnSync(process.execPath, [
      join(scripts, 'report.mjs'), 'status', '--root', rootWithPlan, '--since', '2026-12-17', '--tz', 'Europe/Berlin', '--now', '2026-12-18T09:00',
    ], { encoding: 'utf8', timeout: 15000, env });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(rootWithPlan);
  });

  it('hardens the Windows exe search in report.mjs before it spawns git from the working directory', () => {
    // report.mjs resolves the OMC state root through git. On Windows a bare 'git' would otherwise run a git.exe planted in the cwd.
    const source = readFileSync(REPORT_CLI, 'utf8');
    expect(source).toContain("import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';");
    const call = source.indexOf('\nhardenWindowsExeSearch();\n');
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(source.indexOf('\nmain(process.argv.slice(2))'));
  });

  it('nextWindow returns the newest full window and the missed ones after a long gap', () => {
    expect(nextWindow({ lastEnd: '2026-12-15T00:00', cadence: '1d', now: '2026-12-18T09:00' })).toEqual({
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00' },
      missedWindows: [
        { start: '2026-12-15T00:00', end: '2026-12-16T00:00' },
        { start: '2026-12-16T00:00', end: '2026-12-17T00:00' },
      ],
      missedCount: 2,
    });
  });

  it('nextWindow has no window while the first full one is still open', () => {
    expect(nextWindow({ lastEnd: '2026-12-18T00:00', cadence: '1d', now: '2026-12-18T09:00' })).toEqual({
      window: null,
      missedWindows: [],
      missedCount: 0,
    });
  });

  it('defaultWindow starts at the previous local midnight and states both ends', () => {
    expect(defaultWindow('2026-12-16T23:36', 'Europe/Berlin')).toEqual({
      start: '2026-12-15T00:00', end: '2026-12-16T23:36', tz: 'Europe/Berlin',
    });
  });

  it('defaultWindow converts an instant to the zone wall clock', () => {
    expect(defaultWindow('2026-12-16T22:36:00Z', 'Europe/Berlin')).toEqual({
      start: '2026-12-15T00:00', end: '2026-12-16T23:36', tz: 'Europe/Berlin',
    });
  });

  it('periodic CLI initialises lastEnd, then reports the full window and advances the state', () => {
    const stateDir = join(work, 'state');
    const run = (now: string) => {
      const result = spawnSync(process.execPath, [
        REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', 'Europe/Berlin',
        '--state-dir', stateDir, '--now', now, '--commit',
      ], { encoding: 'utf8', timeout: 15000, env: { ...process.env, HOME: work } });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    expect(run('2026-12-18T09:00').window).toBeNull();
    expect(JSON.parse(readFileSync(join(stateDir, 'report-state.json'), 'utf8')).lastEnd).toBe('2026-12-18T09:00');
    const second = run('2026-12-19T09:30');
    expect(second.window).toEqual({ start: '2026-12-18T09:00', end: '2026-12-19T09:00' });
    expect(JSON.parse(readFileSync(join(stateDir, 'report-state.json'), 'utf8')).lastEnd).toBe('2026-12-19T09:00');
  });
});
