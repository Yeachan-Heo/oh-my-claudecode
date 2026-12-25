import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPortfolio } from '../../skills/manager/scripts/portfolio.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { compactPluginSkillPayload } from '../../src/installer/index.js';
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

/** Plan inventory of a plugin copy: four plans, served two per page whatever limit the caller asks for. */
const PAGED_INVENTORY = `const all = ${JSON.stringify([
  { id: 'done', kind: 'ultragoal', path: '.omc/ultragoal/plans/done', status: 'complete', checked: 1, total: 1 },
  { id: 'p1', kind: 'ultragoal', path: '.omc/ultragoal/plans/p1', status: 'open', checked: 0, total: 2 },
  { id: 'broken', kind: 'planner', path: '.omc/plans/broken.md', status: 'unreadable', checked: 0, total: 0 },
  { id: 'idle', kind: 'planner', path: '.omc/plans/idle.md', status: 'open', checked: 0, total: 3 },
])};
export async function listPlanInventory(directory, options = {}) {
  const offset = options.offset ?? 0;
  const candidates = all.slice(offset, offset + 2);
  return { schema_version: 1, project: directory, active_plan: null, candidates, truncated: offset + candidates.length < all.length };
}
`;

/** Copies the manager scripts into a plugin root of its own. `inventory` is its dist inventory module, null for none. */
function copyPlugin(base: string, inventory: string | null): string {
  const plugin = mkdtempSync(join(base, 'plugin-'));
  const scripts = join(plugin, 'skills', 'manager', 'scripts');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(join(plugin, 'scripts', 'lib'), { recursive: true });
  mkdirSync(join(plugin, 'dist', 'features', 'boulder-state'), { recursive: true });
  for (const file of ['report.mjs', 'portfolio.mjs', 'window.mjs']) copyFileSync(join(MANAGER_SCRIPTS, file), join(scripts, file));
  copyFileSync(STATE_ROOT, join(plugin, 'scripts', 'lib', 'state-root.mjs'));
  copyFileSync(WINDOWS_SEARCH, join(plugin, 'scripts', 'lib', 'windows-search.mjs'));
  writeFileSync(join(plugin, 'package.json'), '{"type": "module"}\n');
  if (inventory !== null) writeFileSync(join(plugin, 'dist', 'features', 'boulder-state', 'inventory.js'), inventory);
  return scripts;
}

/** A real worktree of `repo` at `path`; git needs one commit in the repository to add it. */
function addWorktree(repo: string, path: string): void {
  const commit = spawnSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-q', '-m', 'init']);
  expect(commit.status, commit.stderr.toString()).toBe(0);
  mkdirSync(dirname(path), { recursive: true });
  const add = spawnSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', path]);
  expect(add.status, add.stderr.toString()).toBe(0);
}

/** The dist resolver of a plugin copy: the git top level of a directory, or null outside git, and the OMC root beside it. */
const WORKTREE_PATHS_DIST = `import { execFileSync } from 'node:child_process';
function topLevel(directory) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}
export const getWorktreeRoot = topLevel;
export const getGitTopLevel = topLevel;
export function getOmcRoot(root) {
  return (root ?? process.env.HOME) + '/.omc';
}
`;

/** Environment without the plugin root or the state dir variables, so the default state root is the one of the directory. */
function cleanEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.OMC_STATE_DIR;
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.OMC_PLUGIN_ROOT;
  return { ...env, ...extra };
}

describe('manager portfolio', () => {
  let work: string;
  let rootWithPlan: string;
  let rootWithoutOmc: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), 'omc-manager-')));
    rootWithPlan = join(work, 'alpha');
    rootWithoutOmc = join(work, 'beta');
    mkdirSync(rootWithPlan, { recursive: true });
    mkdirSync(rootWithoutOmc, { recursive: true });
    // A git root: its OMC state root is <root>/.omc, as the inventory resolves it. The home directory is the work dir,
    // so a root outside a repository has no state of its own.
    spawnSync('git', ['init', '-q', rootWithPlan]);
    savedHome = process.env.HOME;
    process.env.HOME = work;
    writeLedger(rootWithPlan, 'p1', [
      { ts: '2026-12-16T22:59:00.000Z', event: 'goal_started', goalId: 'G001' },
      { ts: '2026-12-16T23:30:00.000Z', event: 'goal_started', goalId: 'G001' },
      { ts: '2026-12-17T12:00:00.000Z', event: 'goal_completed', goalId: 'G001', status: 'complete' },
      { ts: '2026-12-17T23:00:00.000Z', event: 'goal_completed', goalId: 'G002', status: 'complete' },
    ]);
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(work, { recursive: true, force: true });
  });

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

  it('reads no shared home state for a missing root or one outside git and workspaces, and reads the home directory itself', async () => {
    mkdirSync(join(work, '.omc', 'ultragoal', 'plans', 'home'), { recursive: true });
    writeFileSync(join(work, '.omc', 'ultragoal', 'plans', 'home', 'ledger.jsonl'), `${JSON.stringify({ ts: '2026-12-17T10:00:00.000Z', event: 'goal_completed', goalId: 'H001', status: 'complete' })}\n`);
    const calls: string[] = [];
    const inventory = async (root: string) => {
      calls.push(root);
      return { total: 0, complete: 0, inProgress: 0, pending: 0, unreadable: 0 };
    };
    const missing = join(work, 'gone');
    const portfolio = await readPortfolio({
      roots: [missing, rootWithoutOmc, work],
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      inventory,
    });
    expect(calls).toEqual([work]);
    expect(portfolio.roots).toHaveLength(1);
    expect(portfolio.roots[0].windowEvents).toBe(1);
    expect(portfolio.coverageGaps).toEqual([
      { root: missing, reason: 'no_omc_dir' },
      { root: rootWithoutOmc, reason: 'no_omc_dir' },
    ]);
  });

  it('reads a repository subdirectory from its repository, and a second root of the same state root only as a gap', async () => {
    const sub = join(rootWithPlan, 'pakiet');
    mkdirSync(sub, { recursive: true });
    const calls: string[] = [];
    const inventory = async (root: string) => {
      calls.push(root);
      return { total: 1, complete: 0, inProgress: 1, pending: 0, unreadable: 0 };
    };
    const portfolio = await readPortfolio({
      roots: [sub, rootWithPlan],
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      inventory,
    });
    expect(calls).toEqual([rootWithPlan]);
    expect(portfolio.roots).toHaveLength(1);
    expect(portfolio.roots[0]).toMatchObject({ root: sub, total: 1, windowEvents: 2 });
    expect(portfolio.coverageGaps).toEqual([{ root: rootWithPlan, reason: 'shares_state_root', sharedWith: sub }]);
  });

  it('reads a repository subdirectory from the repository top when OMC_STATE_DIR moves the state, so its planner plans are counted', async () => {
    const saved = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(work, 'custom-state');
    try {
      const sub = join(rootWithPlan, 'pakiet');
      mkdirSync(sub, { recursive: true });
      const dir = join(await resolveOmcStateRoot(rootWithPlan), 'ultragoal', 'plans', 'p1');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'ledger.jsonl'), `${JSON.stringify({ ts: '2026-12-17T12:00:00.000Z', event: 'goal_completed', goalId: 'G001', status: 'complete' })}\n`);
      const calls: string[] = [];
      const portfolio = await readPortfolio({
        roots: [sub],
        window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
        inventory: async (root: string) => {
          calls.push(root);
          return { total: 1, complete: 0, inProgress: 1, pending: 0, unreadable: 0 };
        },
      });
      expect(calls).toEqual([rootWithPlan]);
      expect(portfolio.roots[0]).toMatchObject({ root: sub, windowEvents: 1 });
      expect(portfolio.coverageGaps).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = saved;
    }
  });

  it('stops at the top of a worktree nested in its repository when OMC_STATE_DIR is set, so the worktree is read and not the repository', async () => {
    const saved = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(work, 'custom-state');
    try {
      const worktree = join(rootWithPlan, '.claude', 'worktrees', 'x');
      addWorktree(rootWithPlan, worktree);
      mkdirSync(join(worktree, 'pakiet'), { recursive: true });
      mkdirSync(await resolveOmcStateRoot(worktree), { recursive: true });
      const calls: string[] = [];
      const portfolio = await readPortfolio({
        roots: [worktree, join(worktree, 'pakiet')],
        window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
        inventory: async (root: string) => {
          calls.push(root);
          return { total: 1, complete: 0, inProgress: 1, pending: 0, unreadable: 0 };
        },
      });
      expect(calls).toEqual([worktree]);
      expect(portfolio.roots[0]).toMatchObject({ root: worktree });
      expect(portfolio.coverageGaps).toEqual([{ root: join(worktree, 'pakiet'), reason: 'shares_state_root', sharedWith: worktree }]);
    } finally {
      if (saved === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = saved;
    }
  });

  it('stops at the top of a repository that is a workspace member when OMC_STATE_DIR is set, so the workspace root is not read', async () => {
    const saved = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(work, 'custom-state');
    try {
      const workspace = join(work, 'workspace');
      const member = join(workspace, 'alpha');
      mkdirSync(member, { recursive: true });
      writeFileSync(join(workspace, '.omc-workspace'), '{"id": "workspace"}\n');
      spawnSync('git', ['init', '-q', member]);
      mkdirSync(await resolveOmcStateRoot(member), { recursive: true });
      const calls: string[] = [];
      const portfolio = await readPortfolio({
        roots: [member],
        window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
        inventory: async (root: string) => {
          calls.push(root);
          return { total: 1, complete: 0, inProgress: 1, pending: 0, unreadable: 0 };
        },
      });
      expect(calls).toEqual([member]);
      expect(portfolio.roots[0]).toMatchObject({ root: member });
      expect(portfolio.coverageGaps).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = saved;
    }
  });

  it('reads a worktree nested in its repository from the worktree itself when OMC_STATE_DIR is unset', async () => {
    const worktree = join(rootWithPlan, '.claude', 'worktrees', 'x');
    addWorktree(rootWithPlan, worktree);
    mkdirSync(join(worktree, 'pakiet'), { recursive: true });
    mkdirSync(await resolveOmcStateRoot(worktree), { recursive: true });
    const calls: string[] = [];
    const portfolio = await readPortfolio({
      roots: [join(worktree, 'pakiet')],
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      inventory: async (root: string) => {
        calls.push(root);
        return { total: 1, complete: 0, inProgress: 1, pending: 0, unreadable: 0 };
      },
    });
    expect(calls).toEqual([worktree]);
    expect(portfolio.roots[0]).toMatchObject({ root: join(worktree, 'pakiet') });
    expect(portfolio.coverageGaps).toEqual([]);
  });

  it('walks up from the real directory of a link into a repository subdirectory, so the repository top is read', async () => {
    const plugin = join(work, 'plugin-real');
    mkdirSync(join(plugin, 'dist', 'lib'), { recursive: true });
    writeFileSync(join(plugin, 'package.json'), '{"type": "module"}\n');
    writeFileSync(join(plugin, 'dist', 'lib', 'worktree-paths.js'), WORKTREE_PATHS_DIST);
    const sub = join(rootWithPlan, 'pakiet');
    mkdirSync(sub, { recursive: true });
    const link = join(work, 'link');
    symlinkSync(sub, link);
    const saved = process.env.CLAUDE_PLUGIN_ROOT;
    process.env.CLAUDE_PLUGIN_ROOT = plugin;
    try {
      const calls: string[] = [];
      const portfolio = await readPortfolio({
        roots: [link],
        window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
        inventory: async (root: string) => {
          calls.push(root);
          return { total: 1, complete: 0, inProgress: 1, pending: 0, unreadable: 0 };
        },
      });
      expect(calls).toEqual([rootWithPlan]);
      expect(portfolio.roots[0]).toMatchObject({ root: link });
      expect(portfolio.coverageGaps).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = saved;
    }
  });

  it('counts a planner plan with checked items as in progress, and a legacy ultragoal plan by the ledger beside its goals.json', () => {
    const legacy = `const all = ${JSON.stringify([
      { id: 'legacy', kind: 'ultragoal', path: '.omc/ultragoal/goals.json', status: 'open', checked: 0, total: 1 },
      { id: 'ticked', kind: 'planner', path: '.omc/plans/ticked.md', status: 'open', checked: 1, total: 3 },
      { id: 'fresh', kind: 'planner', path: '.omc/plans/fresh.md', status: 'open', checked: 0, total: 2 },
    ])};
export async function listPlanInventory(directory, options = {}) {
  const offset = options.offset ?? 0;
  const candidates = all.slice(offset, offset + 2);
  return { schema_version: 1, project: directory, active_plan: null, candidates, truncated: offset + candidates.length < all.length };
}
`;
    const scripts = copyPlugin(work, legacy);
    mkdirSync(join(rootWithPlan, '.omc', 'ultragoal'), { recursive: true });
    writeFileSync(join(rootWithPlan, '.omc', 'ultragoal', 'ledger.jsonl'), `${JSON.stringify({ ts: '2026-12-17T12:00:00.000Z', event: 'goal_started', goalId: 'G001' })}\n`);
    const result = spawnSync(process.execPath, [
      join(scripts, 'report.mjs'), 'status', '--root', rootWithPlan, '--since', '2026-12-15', '--tz', 'Europe/Berlin', '--now', '2026-12-18T09:00',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(result.status, result.stderr).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body.portfolio.roots[0]).toMatchObject({ total: 3, complete: 0, inProgress: 2, pending: 1 });
  });

  it('a plain file in plans/ is not a ledger gap, as a plan folder is not expected to be a file', async () => {
    writeFileSync(join(rootWithPlan, '.omc', 'ultragoal', 'plans', '.DS_Store'), 'finder metadata');
    const portfolio = await readPortfolio({
      roots: [rootWithPlan],
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      inventory: async () => ({ total: 1, complete: 0, inProgress: 1, pending: 0, unreadable: 0 }),
    });
    expect(portfolio.roots[0].windowEvents).toBe(2);
    expect(portfolio.coverageGaps.filter((gap: { reason: string }) => gap.reason === 'ledger_unreadable')).toEqual([]);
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
    writeFileSync(join(plugin, 'package.json'), '{"type": "module"}\n');
    writeFileSync(join(plugin, 'dist', 'features', 'boulder-state', 'inventory.js'), PAGED_INVENTORY);
    const env = { ...process.env, HOME: work };
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.OMC_PLUGIN_ROOT;
    const result = spawnSync(process.execPath, [
      join(scripts, 'report.mjs'), 'status', '--root', rootWithPlan, '--since', '2026-12-15', '--tz', 'Europe/Berlin', '--now', '2026-12-18T09:00',
    ], { encoding: 'utf8', timeout: 15000, env });
    expect(result.status, result.stderr).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body.portfolio.window).toEqual({ start: '2026-12-15T00:00', end: '2026-12-18T09:00', tz: 'Europe/Berlin' });
    expect(body.portfolio.roots[0]).toMatchObject({ root: rootWithPlan, total: 4, complete: 1, inProgress: 1, pending: 1, unreadable: 1 });
    expect(body.portfolio.coverageGaps).toEqual([{ root: rootWithPlan, reason: 'plans_unreadable', count: 1 }]);
  });

  it('finds the plan inventory through the package root the installer records, in a standalone install', () => {
    // Standalone layout: the skill is copied under <config>/skills, its helpers sit under <config>/scripts/lib, and the package
    // stays where npm installed it. Neither plugin root variable is set, and the copy has no dist beside it.
    const config = join(work, 'config');
    const scripts = join(config, 'skills', 'manager', 'scripts');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(join(config, 'scripts', 'lib'), { recursive: true });
    for (const file of ['report.mjs', 'portfolio.mjs', 'window.mjs']) copyFileSync(join(MANAGER_SCRIPTS, file), join(scripts, file));
    copyFileSync(STATE_ROOT, join(config, 'scripts', 'lib', 'state-root.mjs'));
    copyFileSync(WINDOWS_SEARCH, join(config, 'scripts', 'lib', 'windows-search.mjs'));
    const pkg = join(work, 'npm-global', 'oh-my-claude-sisyphus');
    mkdirSync(join(pkg, 'dist', 'features', 'boulder-state'), { recursive: true });
    writeFileSync(join(pkg, 'dist', 'features', 'boulder-state', 'inventory.js'), PAGED_INVENTORY);
    writeFileSync(join(config, 'scripts', 'lib', 'omc-package-root.json'), `${JSON.stringify({ packageRoot: pkg })}\n`);
    const result = spawnSync(process.execPath, [
      join(scripts, 'report.mjs'), 'status', '--root', rootWithPlan, '--since', '2026-12-15', '--tz', 'Europe/Berlin', '--now', '2026-12-18T09:00',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(result.status, result.stderr).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body.portfolio.roots[0]).toMatchObject({ root: rootWithPlan, total: 4, complete: 1, inProgress: 1, pending: 1, unreadable: 1 });
  });

  it('refuses with inventory_unavailable when the recorded package root has no inventory', () => {
    const config = join(work, 'config-stale');
    const scripts = join(config, 'skills', 'manager', 'scripts');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(join(config, 'scripts', 'lib'), { recursive: true });
    for (const file of ['report.mjs', 'portfolio.mjs', 'window.mjs']) copyFileSync(join(MANAGER_SCRIPTS, file), join(scripts, file));
    copyFileSync(STATE_ROOT, join(config, 'scripts', 'lib', 'state-root.mjs'));
    copyFileSync(WINDOWS_SEARCH, join(config, 'scripts', 'lib', 'windows-search.mjs'));
    writeFileSync(join(config, 'scripts', 'lib', 'omc-package-root.json'), `${JSON.stringify({ packageRoot: join(work, 'removed-package') })}\n`);
    const result = spawnSync(process.execPath, [
      join(scripts, 'report.mjs'), 'status', '--root', rootWithPlan, '--since', '2026-12-15', '--tz', 'Europe/Berlin', '--now', '2026-12-18T09:00',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('inventory_unavailable');
  });

  it('the compacted plugin install keeps a locator for the report script in every command of the body', () => {
    // A compacted install reads the full body from skill-bodies/, where CLAUDE_SKILL_DIR is not substituted.
    const plugin = mkdtempSync(join(work, 'compact-'));
    const skillDir = join(plugin, 'skills', 'manager');
    mkdirSync(skillDir, { recursive: true });
    copyFileSync(fileURLToPath(new URL('../../skills/manager/SKILL.md', import.meta.url)), join(skillDir, 'SKILL.md'));
    const result = compactPluginSkillPayload(plugin);
    expect(result.errors).toEqual([]);
    expect(result.compacted).toBe(1);
    const body = readFileSync(join(plugin, 'skill-bodies', 'manager', 'SKILL.md'), 'utf8');
    expect(body).not.toContain('"${CLAUDE_SKILL_DIR}/scripts/report.mjs"');
    expect(body).toContain('node "$H/scripts/report.mjs" status');
    expect(body).toContain('node "$H/scripts/report.mjs" periodic');
    expect(body).toContain('"${CLAUDE_PLUGIN_ROOT}/skills/manager"');
    // The compacted body is read as text, so the note that tells the model where the report script is must come before its first command.
    const note = body.indexOf('that directory also holds `scripts/`');
    expect(note).toBeGreaterThan(-1);
    expect(note).toBeLessThan(body.indexOf('```'));
  });

  it('reads the ledgers of the state root that OMC_STATE_DIR moves out of the repository', async () => {
    const saved = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(work, 'custom-state');
    try {
      const dir = join(await resolveOmcStateRoot(rootWithPlan), 'ultragoal', 'plans', 'p1');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'ledger.jsonl'), `${JSON.stringify({ ts: '2026-12-17T12:00:00.000Z', event: 'goal_completed', goalId: 'G001', status: 'complete' })}\n`);
      const portfolio = await readPortfolio({
        roots: [rootWithPlan],
        window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
        inventory: async () => ({ total: 1, complete: 1, inProgress: 0, pending: 0, unreadable: 0 }),
      });
      expect(portfolio.roots[0].windowEvents).toBe(1);
      expect(portfolio.coverageGaps).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = saved;
    }
  });

  it('counts the events of plans archived in plans-archive, as the inventory moves them there', async () => {
    const dir = join(rootWithPlan, '.omc', 'ultragoal', 'plans-archive', 'p3');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ledger.jsonl'), `${JSON.stringify({ ts: '2026-12-17T09:00:00.000Z', event: 'goal_completed', goalId: 'G009', status: 'complete' })}\n`);
    const portfolio = await readPortfolio({
      roots: [rootWithPlan],
      window: { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' },
      inventory: async () => ({ total: 2, complete: 1, inProgress: 1, pending: 0, unreadable: 0 }),
    });
    expect(portfolio.roots[0].windowEvents).toBe(3);
    expect(portfolio.roots[0].events.filter((event: { archived: boolean }) => event.archived).map((event: { plan: string }) => event.plan)).toEqual(['p3']);
  });

  it('counts an event at a DST midnight into the local day it belongs to', async () => {
    writeLedger(rootWithPlan, 'dst', [
      { ts: '2026-03-28T23:00:00.000Z', event: 'goal_completed', goalId: 'G001', status: 'complete' },
      { ts: '2026-03-29T22:00:00.000Z', event: 'goal_completed', goalId: 'G002', status: 'complete' },
      { ts: '2026-10-24T22:00:00.000Z', event: 'goal_completed', goalId: 'G003', status: 'complete' },
      { ts: '2026-10-25T23:00:00.000Z', event: 'goal_completed', goalId: 'G004', status: 'complete' },
    ]);
    const inventory = async () => ({ total: 1, complete: 1, inProgress: 0, pending: 0, unreadable: 0 });
    const march = await readPortfolio({ roots: [rootWithPlan], window: { start: '2026-03-29T00:00', end: '2026-03-30T00:00', tz: 'Europe/Berlin' }, inventory });
    const october = await readPortfolio({ roots: [rootWithPlan], window: { start: '2026-10-25T00:00', end: '2026-10-26T00:00', tz: 'Europe/Berlin' }, inventory });
    expect(march.roots[0].events.filter((event: { plan: string | null }) => event.plan === 'dst').map((event: { goalId: string }) => event.goalId)).toEqual(['G001']);
    expect(october.roots[0].events.filter((event: { plan: string | null }) => event.plan === 'dst').map((event: { goalId: string }) => event.goalId)).toEqual(['G003']);
  });

  it('records state and inventory failures as coverage gaps, never as a quiet pass', async () => {
    const window = { start: '2026-12-17T00:00', end: '2026-12-18T00:00', tz: 'Europe/Berlin' };
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    const noState = await readPortfolio({
      roots: [rootWithPlan],
      window,
      fs: { stat: async () => { throw denied; }, readdir: async () => { throw denied; }, readFile: async () => { throw denied; } },
      inventory: async () => ({ total: 1, complete: 0, inProgress: 0, pending: 1, unreadable: 0 }),
    });
    expect(noState.roots).toEqual([]);
    expect(noState.coverageGaps).toEqual([{ root: rootWithPlan, reason: 'omc_unreadable' }]);
    const noLedgers = await readPortfolio({
      roots: [rootWithPlan],
      window,
      fs: { stat: async () => ({ isDirectory: () => true }), readdir: async () => { throw denied; }, readFile: async () => { throw denied; } },
      inventory: async () => ({ total: 1, complete: 0, inProgress: 0, pending: 1, unreadable: 0 }),
    });
    expect(noLedgers.coverageGaps).toEqual(expect.arrayContaining([
      { root: rootWithPlan, reason: 'plans_dir_unreadable' },
      { root: rootWithPlan, reason: 'ledger_unreadable', plan: null },
    ]));
    const noInventory = await readPortfolio({ roots: [rootWithPlan], window, inventory: async () => { throw new Error('boom'); } });
    expect(noInventory.coverageGaps).toEqual([{ root: rootWithPlan, reason: 'inventory_error' }]);
  });

  it('periodic reports the window of the state root, lists missed windows and keeps the coverage gaps', () => {
    const scripts = copyPlugin(work, PAGED_INVENTORY);
    const stateDir = join(work, 'state-periodic');
    const run = (now: string, commit: boolean) => spawnSync(process.execPath, [
      join(scripts, 'report.mjs'), 'periodic', '--root', rootWithPlan, '--root', rootWithoutOmc,
      '--cadence', '1d', '--tz', 'Europe/Berlin', '--state-dir', stateDir, '--now', now, ...(commit ? ['--commit'] : []),
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(run('2026-12-17T08:00', true).status).toBe(0);
    const second = run('2026-12-18T09:00', true);
    expect(second.status, second.stderr).toBe(0);
    const body = JSON.parse(second.stdout);
    expect(body.window).toEqual({ start: '2026-12-17T08:00', end: '2026-12-18T08:00' });
    expect(body.portfolio.roots[0].events.map((event: { goalId: string }) => event.goalId)).toEqual(['G001', 'G002']);
    expect(body.coverageGaps).toContainEqual({ root: rootWithoutOmc, reason: 'no_omc_dir' });
    const late = JSON.parse(run('2026-12-20T09:00', false).stdout);
    expect(late.window).toEqual({ start: '2026-12-19T08:00', end: '2026-12-20T08:00' });
    expect(late.coverageGaps).toContainEqual({ reason: 'missed_cadence', missed: 1 });
  });

  it('periodic exits 3 when the plan inventory is missing and leaves the state file as it was', () => {
    const scripts = copyPlugin(work, null);
    const stateDir = join(work, 'state-missing-inventory');
    mkdirSync(stateDir, { recursive: true });
    const stateFile = join(stateDir, 'report-state.json');
    writeFileSync(stateFile, JSON.stringify({ lastEnd: '2026-12-17T08:00', tz: 'Europe/Berlin', cadence: '1d', roots: [resolve(rootWithPlan)] }));
    const before = readFileSync(stateFile, 'utf8');
    const result = spawnSync(process.execPath, [
      join(scripts, 'report.mjs'), 'periodic', '--root', rootWithPlan, '--cadence', '1d', '--tz', 'Europe/Berlin', '--state-dir', stateDir, '--now', '2026-12-18T09:00', '--commit',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('inventory_unavailable');
    expect(readFileSync(stateFile, 'utf8')).toBe(before);
  });

  it('periodic refuses a state file written for another cadence or set of roots', () => {
    const stateDir = join(work, 'state-cadence');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'report-state.json'), JSON.stringify({ lastEnd: '2026-12-17T08:00', tz: 'Europe/Berlin', cadence: '1d', roots: [resolve(rootWithPlan)] }));
    const result = spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithPlan, '--cadence', '1w', '--tz', 'Europe/Berlin', '--state-dir', stateDir, '--now', '2026-12-18T09:00', '--commit',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('another cadence or set of roots');
  });

  it('periodic refuses a state file written for another set of roots, and accepts the same set in another order', () => {
    const scripts = copyPlugin(work, PAGED_INVENTORY);
    const stateDir = join(work, 'state-roots');
    const run = (roots: string[], now: string) => spawnSync(process.execPath, [
      join(scripts, 'report.mjs'), 'periodic', ...roots.flatMap((root) => ['--root', root]), '--cadence', '1d', '--tz', 'Europe/Berlin', '--state-dir', stateDir, '--now', now, '--commit',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(run([rootWithPlan, rootWithoutOmc], '2026-12-17T08:00').status).toBe(0);
    const reversed = run([rootWithoutOmc, rootWithPlan], '2026-12-18T09:00');
    expect(reversed.status, reversed.stderr).toBe(0);
    const other = run([rootWithPlan], '2026-12-18T09:00');
    expect(other.status).toBe(1);
    expect(other.stderr).toContain('another cadence or set of roots');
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
    expect(JSON.parse(readFileSync(join(stateDir, 'report-state.json'), 'utf8'))).toEqual({
      lastEnd: '2026-12-18T09:00', tz: 'Europe/Berlin', cadence: '1d', roots: [resolve(rootWithoutOmc)],
    });
    const other = run('UTC');
    expect(other.status).toBe(1);
    expect(other.stderr).toContain('Europe/Berlin');
  });

  it('a run without --commit leaves the state alone and counts the missed windows; a corrupt state is a clear failure', () => {
    const stateDir = join(work, 'state');
    mkdirSync(stateDir, { recursive: true });
    const stateFile = join(stateDir, 'report-state.json');
    writeFileSync(stateFile, `${JSON.stringify({ lastEnd: '2026-12-15T09:00', tz: 'Europe/Berlin', cadence: '1d', roots: [resolve(rootWithoutOmc)] })}\n`);
    const before = readFileSync(stateFile, 'utf8');
    const preview = spawnSync(process.execPath, [
      REPORT_CLI, 'periodic', '--root', rootWithoutOmc, '--cadence', '1d', '--tz', 'Europe/Berlin', '--state-dir', stateDir, '--now', '2026-12-18T09:30',
    ], { encoding: 'utf8', timeout: 15000, env: cleanEnv(work) });
    expect(preview.status, preview.stderr).toBe(0);
    const body = JSON.parse(preview.stdout);
    expect(body.window).toEqual({ start: '2026-12-17T09:00', end: '2026-12-18T09:00' });
    expect(body.missedCount).toBe(2);
    expect(body.coverageGaps).toEqual(expect.arrayContaining([{ reason: 'missed_cadence', missed: 2 }, { root: rootWithoutOmc, reason: 'no_omc_dir' }]));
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
