/**
 * Manager portfolio: plan counts and ultragoal ledger events across several repository roots.
 *
 * Root handling (one entry per root, coverage gaps for roots that were not read) is adapted from
 * loopx (Apache-2.0): loopx/capabilities/manager_context/templates/REPORTING.md. A root that was not
 * read is a coverage gap, never a lack of progress.
 *
 * Plan counts come from the plugin's plan inventory (listPlanInventory in
 * dist/features/boulder-state/inventory.js). This module does not count plans itself: when the
 * inventory cannot be loaded it throws inventory_unavailable.
 */

import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';
import { wallToInstant } from './window.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

export const PORTFOLIO_SCHEMA_VERSION = 1;
const INVENTORY_PAGE_SIZE = 100;
// Names of the ultragoal layout: src/ultragoal/artifacts.ts (ULTRAGOAL_GOALS, ULTRAGOAL_LEDGER, ULTRAGOAL_PLANS_SUBDIR)
// and src/features/boulder-state/inventory.ts (ULTRAGOAL_ARCHIVE_DIR).
const ULTRAGOAL_DIR = 'ultragoal';
const PLANS_SUBDIR = 'plans';
const ARCHIVE_SUBDIR = 'plans-archive';
const GOALS_NAME = 'goals.json';
const LEDGER_NAME = 'ledger.jsonl';

export class InventoryUnavailableError extends Error {
  constructor(cause) {
    super('The OMC plan inventory cannot be loaded. Set CLAUDE_PLUGIN_ROOT or OMC_PLUGIN_ROOT to an installed OMC root.', { cause });
    this.code = 'inventory_unavailable';
  }
}

const defaultFs = {
  readFile: (path) => readFile(path, 'utf8'),
  readdir: (path) => readdir(path),
  stat: (path) => stat(path),
};

// Written by the standalone installer beside the copied helpers: { "packageRoot": "<the installed OMC package>" }.
const PACKAGE_ROOT_RECORD = fileURLToPath(new URL('../../../scripts/lib/omc-package-root.json', import.meta.url));

/** The package root the installer recorded, when its plan inventory is there; null otherwise. */
function recordedPackageRoot() {
  try {
    const root = JSON.parse(readFileSync(PACKAGE_ROOT_RECORD, 'utf8')).packageRoot;
    return typeof root === 'string' && existsSync(join(root, 'dist', 'features', 'boulder-state', 'inventory.js')) ? root : null;
  } catch {
    return null;
  }
}

function pluginRoot() {
  if (process.env.CLAUDE_PLUGIN_ROOT) return process.env.CLAUDE_PLUGIN_ROOT;
  if (process.env.OMC_PLUGIN_ROOT) return process.env.OMC_PLUGIN_ROOT;
  for (const name of ['oh-my-claude-sisyphus', 'oh-my-claudecode']) {
    try {
      const candidate = dirname(dirname(fileURLToPath(import.meta.resolve(name))));
      const metadata = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
      if (metadata.name === name) return candidate;
    } catch {
      // Try the next package name.
    }
  }
  // This script lives in <plugin root>/skills/manager/scripts, which a Bash call from a skill does not get from the env.
  const beside = fileURLToPath(new URL('../../..', import.meta.url));
  if (existsSync(join(beside, 'dist', 'features', 'boulder-state', 'inventory.js'))) return beside;
  // A standalone install copies this skill under <config>/skills, where the installer records the package it came from.
  const recorded = recordedPackageRoot();
  if (recorded !== null) return recorded;
  throw new InventoryUnavailableError(new Error('no plugin root found'));
}

let listPlanInventoryCache = null;

async function loadListPlanInventory() {
  if (listPlanInventoryCache) return listPlanInventoryCache;
  try {
    const url = pathToFileURL(join(pluginRoot(), 'dist', 'features', 'boulder-state', 'inventory.js')).href;
    const api = await import(url);
    if (typeof api.listPlanInventory !== 'function') throw new Error('listPlanInventory is not exported');
    listPlanInventoryCache = api.listPlanInventory;
    return listPlanInventoryCache;
  } catch (cause) {
    if (cause instanceof InventoryUnavailableError) throw cause;
    throw new InventoryUnavailableError(cause);
  }
}

/**
 * Plan counts of one root, read from the plugin's plan inventory page by page.
 * `unreadable` counts plans whose files could not be read; they are not counted as pending or in progress.
 * An ultragoal plan is in progress when one of its goals was started (goal_started in its ledger), not only when a goal is complete.
 */
export async function loadPlanCounts(root) {
  const listPlanInventory = await loadListPlanInventory();
  const counts = { total: 0, complete: 0, inProgress: 0, pending: 0, unreadable: 0 };
  let offset = 0;
  for (;;) {
    const page = await listPlanInventory(root, { limit: INVENTORY_PAGE_SIZE, offset });
    for (const plan of page.candidates) {
      counts.total += 1;
      if (plan.status === 'complete') counts.complete += 1;
      else if (plan.status === 'unreadable') counts.unreadable += 1;
      else if (plan.checked > 0 || (plan.kind === 'ultragoal' && (await hasStartedGoal(root, plan.path)))) counts.inProgress += 1;
      else counts.pending += 1;
    }
    if (!page.truncated || page.candidates.length === 0) return counts;
    offset += page.candidates.length;
  }
}

/** Whether a stat error means the path is absent, as opposed to unreadable. */
function isAbsent(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

/**
 * The OMC state roots that belong to no single repository: the home fallback and the non-git directory of OMC_STATE_DIR.
 * A root outside git and workspaces resolves to one of them, so it has no state of its own.
 */
function sharedStateRoots() {
  const roots = [join(homedir(), '.omc')];
  if (process.env.OMC_STATE_DIR) roots.push(join(process.env.OMC_STATE_DIR, 'non-git'));
  return roots;
}

/**
 * The OMC state root of a repository root as the inventory resolves it (OMC_STATE_DIR, workspace marker or git root).
 * `state` is `missing` when the root is not an existing directory, when it has no state of its own (only the home
 * directory may use the shared home state) or when its state root does not exist; `unreadable` when a stat fails otherwise.
 * `inventoryRoot` is the directory to give the inventory, so that it reads the same state root.
 */
async function stateRootOf(fs, root) {
  const absolute = resolve(root);
  try {
    if (!(await fs.stat(absolute)).isDirectory()) return { state: 'missing' };
  } catch (error) {
    return { state: isAbsent(error) ? 'missing' : 'unreadable' };
  }
  const omcRoot = await resolveOmcStateRoot(absolute);
  if (absolute !== resolve(homedir()) && sharedStateRoots().includes(omcRoot)) return { state: 'missing' };
  try {
    if (!(await fs.stat(omcRoot)).isDirectory()) return { state: 'missing' };
  } catch (error) {
    return { state: isAbsent(error) ? 'missing' : 'unreadable' };
  }
  // The inventory reads the planner plans of the directory it is given, so a repository subdirectory is given the top of
  // the repository or workspace that owns omcRoot. Its ultragoal state comes from omcRoot either way.
  return { omcRoot, inventoryRoot: await repositoryTop(absolute, omcRoot), state: 'present' };
}

/** The highest ancestor of `directory` whose OMC state root is still `omcRoot`: the top of the repository or workspace. */
async function repositoryTop(directory, omcRoot) {
  const home = await realpath(homedir()).catch(() => resolve(homedir()));
  // The walk starts from the real directory, so a link into a repository subdirectory climbs from that repository.
  let top = await realpath(directory);
  // The home directory is the top of the shared home state, so the walk stops there and never reaches '/'.
  while (top !== home) {
    // With OMC_STATE_DIR the checkouts of one repository (worktrees, workspace members) share a state root: stop at the checkout top.
    if (process.env.OMC_STATE_DIR && existsSync(join(top, '.git'))) break;
    const parent = dirname(top);
    if (parent === top || (await resolveOmcStateRoot(parent)) !== omcRoot) break;
    top = parent;
  }
  return top;
}

/** An ultragoal plan with a started goal in its ledger. The inventory counts only completed goals, so this is the only sign of a goal in progress, failed or blocked. */
async function hasStartedGoal(root, planPath) {
  const resolved = resolve(root, planPath);
  const dir = planPath.endsWith(GOALS_NAME) ? dirname(resolved) : resolved;
  let text;
  try {
    text = await readFile(join(dir, LEDGER_NAME), 'utf8');
  } catch {
    return false;
  }
  return text.split('\n').some((line) => {
    try {
      return JSON.parse(line)?.event === 'goal_started';
    } catch {
      return false;
    }
  });
}

async function readdirOrEmpty(fs, path, root, gaps) {
  try {
    return await fs.readdir(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') gaps.push({ root, reason: 'plans_dir_unreadable' });
    return [];
  }
}

/** Ledger events inside [startMs, endMs) of every plan of one state root, active or archived, and of the legacy ledger. */
async function readLedgerEvents(fs, root, omcRoot, startMs, endMs, gaps) {
  const ultragoal = join(omcRoot, ULTRAGOAL_DIR);
  const ledgers = [{ plan: null, archived: false, path: join(ultragoal, LEDGER_NAME) }];
  for (const [subdir, archived] of [[PLANS_SUBDIR, false], [ARCHIVE_SUBDIR, true]]) {
    for (const plan of await readdirOrEmpty(fs, join(ultragoal, subdir), root, gaps)) {
      ledgers.push({ plan, archived, path: join(ultragoal, subdir, plan, LEDGER_NAME) });
    }
  }
  const events = [];
  for (const ledger of ledgers) {
    let text;
    try {
      text = await fs.readFile(ledger.path);
    } catch (error) {
      // ENOTDIR: a plain file in plans/ or plans-archive/ (for example .DS_Store) has no ledger, the same as a missing one.
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') gaps.push({ root, reason: 'ledger_unreadable', plan: ledger.plan });
      continue;
    }
    let unparsed = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        unparsed += 1;
        continue;
      }
      const ms = typeof entry?.ts === 'string' ? Date.parse(entry.ts) : Number.NaN;
      if (Number.isNaN(ms)) {
        unparsed += 1;
        continue;
      }
      if (ms >= startMs && ms < endMs) {
        events.push({
          plan: ledger.plan,
          archived: ledger.archived,
          ts: entry.ts,
          event: entry.event ?? null,
          goalId: entry.goalId ?? null,
          status: entry.status ?? null,
        });
      }
    }
    if (unparsed > 0) gaps.push({ root, reason: 'ledger_unparsed', plan: ledger.plan, lines: unparsed });
  }
  return events;
}

/**
 * Reads the portfolio of several roots for one window.
 * @param {{roots: string[], window: {start: string, end: string, tz: string}, fs?: object, inventory?: Function}} options
 *   `inventory(root)` resolves to `{total, complete, inProgress, pending, unreadable}`.
 */
export async function readPortfolio({ roots, window, fs = defaultFs, inventory = loadPlanCounts }) {
  if (!window || typeof window.tz !== 'string') throw new Error('The window needs start, end and tz.');
  const startMs = wallToInstant(window.start, window.tz);
  const endMs = wallToInstant(window.end, window.tz);
  if (startMs >= endMs) throw new Error('The window start must be before its end.');

  const portfolio = {
    schema_version: PORTFOLIO_SCHEMA_VERSION,
    window: { start: window.start, end: window.end, tz: window.tz },
    roots: [],
    coverageGaps: [],
  };
  // Roots that resolve to one state root (a repeated root, two members of one workspace, a repository subdirectory) share
  // its plans and ledgers. The first root reads them; the others are gaps that name it, so nothing is counted twice.
  const readBy = new Map();
  for (const root of roots) {
    const { omcRoot, inventoryRoot, state } = await stateRootOf(fs, root);
    if (state === 'missing') {
      portfolio.coverageGaps.push({ root, reason: 'no_omc_dir' });
      continue;
    }
    if (state === 'unreadable') {
      portfolio.coverageGaps.push({ root, reason: 'omc_unreadable' });
      continue;
    }
    if (readBy.has(omcRoot)) {
      portfolio.coverageGaps.push({ root, reason: 'shares_state_root', sharedWith: readBy.get(omcRoot) });
      continue;
    }
    let counts;
    try {
      counts = await inventory(inventoryRoot);
    } catch (error) {
      if (error?.code === 'inventory_unavailable') throw error;
      portfolio.coverageGaps.push({ root, reason: 'inventory_error' });
      continue;
    }
    readBy.set(omcRoot, root);
    const { total, complete, inProgress, pending, unreadable = 0 } = counts;
    if (unreadable > 0) portfolio.coverageGaps.push({ root, reason: 'plans_unreadable', count: unreadable });
    const events = await readLedgerEvents(fs, root, omcRoot, startMs, endMs, portfolio.coverageGaps);
    portfolio.roots.push({ root, total, complete, inProgress, pending, unreadable, windowEvents: events.length, events });
  }
  return portfolio;
}
