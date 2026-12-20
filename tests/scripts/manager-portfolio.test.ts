import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/** Environment without the plugin root or the state dir variables, so the default state root is the one of the directory. */
function cleanEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extra };
  delete env.OMC_STATE_DIR;
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.OMC_PLUGIN_ROOT;
  return env;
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
  it('keeps the periodic state under the OMC state root of the git repository, from a subdirectory', () => {
    const repo = join(work, 'repo');
    const sub = join(repo, 'packages', 'a');
    mkdirSync(sub, { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const result = spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', 'Europe/Berlin', '--now', '2026-12-18T09:00', '--commit',
    ], { cwd: sub, encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(repo, '.omc', 'state', 'manager', 'report-state.json'), 'utf8')).lastEnd).toBe('2026-12-18T09:00');
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('moves the periodic state to OMC_STATE_DIR when it is set, and writes nothing into the repository', () => {
    const repo = join(work, 'repo');
    const sub = join(repo, 'packages', 'a');
    const custom = join(work, 'custom-state');
    mkdirSync(sub, { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const result = spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', 'Europe/Berlin', '--now', '2026-12-18T09:00', '--commit',
    ], { cwd: sub, encoding: 'utf8', timeout: 15000, env: cleanEnv(work, { OMC_STATE_DIR: custom }) });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(repo, '.omc'))).toBe(false);
    expect(readdirSync(custom, { recursive: true }).some((entry) => String(entry).endsWith('report-state.json'))).toBe(true);
  });

  it('warns when a periodic state file is left at the old working-directory location, which is not read', () => {
    const old = join(work, 'alpha', '.omc', 'state', 'manager');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'report-state.json'), `${JSON.stringify({ lastEnd: '2026-12-10T09:00' })}\n`);
    const result = spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', 'Europe/Berlin', '--now', '2026-12-18T09:00',
    ], { cwd: rootWithPlan, encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('is not read');
  });

  it('warns when the periodic state falls back to the home directory outside git and workspaces', () => {
    const loose = join(work, 'loose');
    mkdirSync(loose, { recursive: true });
    const result = spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', 'Europe/Berlin', '--now', '2026-12-18T09:00',
    ], { cwd: loose, encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('not in a git repository');
  });

  it('stores the zone with lastEnd and refuses a run in another zone', () => {
    const stateDir = join(work, 'state');
    const run = (tz: string) => spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', tz,
      '--state-dir', stateDir, '--now', '2026-12-18T09:00', '--commit',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(run('Europe/Berlin').status).toBe(0);
    expect(JSON.parse(readFileSync(join(stateDir, 'report-state.json'), 'utf8'))).toEqual({ lastEnd: '2026-12-18T09:00', tz: 'Europe/Berlin' });
    const other = run('UTC');
    expect(other.status).toBe(1);
    expect(other.stderr).toContain('Europe/Berlin');
  });

  it('a run without --commit leaves the state alone and counts the missed windows; a corrupt state is a clear failure', () => {
    const stateDir = join(work, 'state');
    mkdirSync(stateDir, { recursive: true });
    const stateFile = join(stateDir, 'report-state.json');
    writeFileSync(stateFile, `${JSON.stringify({ lastEnd: '2026-12-15T09:00', tz: 'Europe/Berlin' })}\n`);
    const before = readFileSync(stateFile, 'utf8');
    const preview = spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', 'Europe/Berlin', '--state-dir', stateDir, '--now', '2026-12-18T09:30',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(preview.status, preview.stderr).toBe(0);
    const body = JSON.parse(preview.stdout);
    expect(body.window).toEqual({ start: '2026-12-17T09:00', end: '2026-12-18T09:00' });
    expect(body.missedCount).toBe(2);
    expect(readFileSync(stateFile, 'utf8')).toBe(before);
    writeFileSync(stateFile, '{"lastEnd": ');
    const corrupt = spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', 'Europe/Berlin', '--state-dir', stateDir, '--now', '2026-12-18T09:30', '--commit',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(corrupt.status).toBe(1);
    expect(corrupt.stderr).toContain('is not valid JSON');
  });

  it('refuses an invalid --now before the first run writes any state', () => {
    const stateDir = join(work, 'state');
    const result = spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', 'Europe/Berlin', '--state-dir', stateDir, '--now', '2026-02-30T10:00', '--commit',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(result.status).toBe(1);
    expect(existsSync(join(stateDir, 'report-state.json'))).toBe(false);
  });

  it('the manager skill prints a schedule line that runs periodic with its roots and --commit', () => {
    const skill = readFileSync(fileURLToPath(new URL('../../skills/manager/SKILL.md', import.meta.url)), 'utf8');
    const line = skill.match(/`\/loop 1d [^`]*`/)?.[0] ?? '';
    expect(line).toContain('periodic --root <dir>');
    expect(line).toContain('--cadence 1d --commit');
  });

  it('nextWindow reads the 12h and 1w cadences and refuses an unknown cadence or a malformed lastEnd', () => {
    expect(nextWindow({ lastEnd: '2026-12-14T00:00', cadence: '12h', now: '2026-12-14T13:00' })).toEqual({
      window: { start: '2026-12-14T00:00', end: '2026-12-14T12:00' }, missedWindows: [], missedCount: 0,
    });
    expect(nextWindow({ lastEnd: '2026-12-01T00:00', cadence: '1w', now: '2026-12-18T09:00' })).toEqual({
      window: { start: '2026-12-08T00:00', end: '2026-12-15T00:00' },
      missedWindows: [{ start: '2026-12-01T00:00', end: '2026-12-08T00:00' }],
      missedCount: 1,
    });
    expect(() => nextWindow({ lastEnd: '2026-12-14T00:00', cadence: '1 d', now: '2026-12-18T09:00' })).toThrow(/Invalid cadence/);
    expect(() => nextWindow({ lastEnd: '2026-12-14T00:00', cadence: '0d', now: '2026-12-18T09:00' })).toThrow(/Invalid cadence/);
    expect(() => nextWindow({ lastEnd: '2026-12-18', cadence: '1d', now: '2026-12-18T09:00' })).toThrow(/Invalid wall-clock time/);
  });

  it('nextWindow moves nothing when now is before lastEnd', () => {
    expect(nextWindow({ lastEnd: '2026-12-18T09:00', cadence: '1d', now: '2026-12-17T09:00' })).toEqual({
      window: null, missedWindows: [], missedCount: 0,
    });
  });

  it('daily windows across the DST changes are wall-clock days that touch without overlap', () => {
    expect(nextWindow({ lastEnd: '2026-03-28T00:00', cadence: '1d', now: '2026-03-30T12:00' })).toEqual({
      window: { start: '2026-03-29T00:00', end: '2026-03-30T00:00' },
      missedWindows: [{ start: '2026-03-28T00:00', end: '2026-03-29T00:00' }],
      missedCount: 1,
    });
    expect(nextWindow({ lastEnd: '2026-10-24T00:00', cadence: '1d', now: '2026-10-26T00:00' })).toEqual({
      window: { start: '2026-10-25T00:00', end: '2026-10-26T00:00' },
      missedWindows: [{ start: '2026-10-24T00:00', end: '2026-10-25T00:00' }],
      missedCount: 1,
    });
  });

  it('defaultWindow on the DST days starts at the previous local midnight', () => {
    expect(defaultWindow('2026-03-29T12:00', 'Europe/Berlin')).toEqual({ start: '2026-03-28T00:00', end: '2026-03-29T12:00', tz: 'Europe/Berlin' });
    expect(defaultWindow('2026-10-25T08:00', 'Europe/Berlin')).toEqual({ start: '2026-10-24T00:00', end: '2026-10-25T08:00', tz: 'Europe/Berlin' });
    expect(() => defaultWindow('2026-02-30T10:00', 'Europe/Berlin')).toThrow(/Invalid wall-clock time/);
  });

  it('counts a ledger line without ts or with bad JSON as unparsed, and keeps the offset timestamps', async () => {
    const dir = join(rootWithPlan, '.omc', 'ultragoal', 'plans', 'p1');
    writeFileSync(join(dir, 'ledger.jsonl'), [
      JSON.stringify({ ts: '2026-12-17T12:00:00.000Z', event: 'goal_completed' }),
      'not json',
      JSON.stringify({ event: 'goal_completed' }),
      JSON.stringify({ ts: '2026-12-17T14:00:00+01:00', event: 'goal_started' }),
    ].join('\n') + '\n');
    const portfolio = await readPortfolio({
      roots: [rootWithPlan],
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      inventory: async () => ({ total: 1, complete: 0, inProgress: 1, pending: 0, unreadable: 0 }),
    });
    expect(portfolio.roots[0].windowEvents).toBe(2);
    expect(portfolio.coverageGaps).toContainEqual({ root: rootWithPlan, reason: 'ledger_unparsed', plan: 'p1', lines: 2 });
  });

  it('counts the events of every plan of one root and reports no gap for a root with no legacy ledger', async () => {
    writeLedger(rootWithPlan, 'p2', [{ ts: '2026-12-17T09:00:00.000Z', event: 'goal_completed', goalId: 'G009', status: 'complete' }]);
    const portfolio = await readPortfolio({
      roots: [rootWithPlan],
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      inventory: async () => ({ total: 2, complete: 1, inProgress: 1, pending: 0, unreadable: 0 }),
    });
    expect(portfolio.roots[0].windowEvents).toBe(3);
    expect(portfolio.roots[0].events.map((event: { plan: string | null }) => event.plan).sort()).toEqual(['p1', 'p1', 'p2']);
    expect(portfolio.coverageGaps.filter((gap: { reason: string }) => gap.reason.startsWith('ledger'))).toEqual([]);
  });
});
