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
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { wallToInstant } from './window.mjs';

export const PORTFOLIO_SCHEMA_VERSION = 1;
const INVENTORY_PAGE_SIZE = 100;
const OMC_ULTRAGOAL = join('.omc', 'ultragoal');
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
      else if (plan.checked > 0) counts.inProgress += 1;
      else counts.pending += 1;
    }
    if (!page.truncated || page.candidates.length === 0) return counts;
    offset += page.candidates.length;
  }
}

async function omcState(fs, root) {
  try {
    return (await fs.stat(join(root, '.omc'))).isDirectory() ? 'present' : 'missing';
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

async function readdirOrEmpty(fs, path, root, gaps) {
  try {
    return await fs.readdir(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') gaps.push({ root, reason: 'plans_dir_unreadable' });
    return [];
  }
}

/** Ledger events of every active plan of one root (and the legacy single-plan ledger) inside [startMs, endMs). */
async function readLedgerEvents(fs, root, startMs, endMs, gaps) {
  const ledgers = [{ plan: null, path: join(root, OMC_ULTRAGOAL, LEDGER_NAME) }];
  const planIds = await readdirOrEmpty(fs, join(root, OMC_ULTRAGOAL, 'plans'), root, gaps);
  for (const plan of planIds) {
    ledgers.push({ plan, path: join(root, OMC_ULTRAGOAL, 'plans', plan, LEDGER_NAME) });
  }
  const events = [];
  for (const ledger of ledgers) {
    let text;
    try {
      text = await fs.readFile(ledger.path);
    } catch (error) {
      if (error?.code !== 'ENOENT') gaps.push({ root, reason: 'ledger_unreadable', plan: ledger.plan });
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
  for (const root of roots) {
    const state = await omcState(fs, root);
    if (state === 'missing') {
      portfolio.coverageGaps.push({ root, reason: 'no_omc_dir' });
      continue;
    }
    if (state === 'unreadable') {
      portfolio.coverageGaps.push({ root, reason: 'omc_unreadable' });
      continue;
    }
    let counts;
    try {
      counts = await inventory(root);
    } catch (error) {
      if (error?.code === 'inventory_unavailable') throw error;
      portfolio.coverageGaps.push({ root, reason: 'inventory_error' });
      continue;
    }
    const { total, complete, inProgress, pending, unreadable = 0 } = counts;
    if (unreadable > 0) portfolio.coverageGaps.push({ root, reason: 'plans_unreadable', count: unreadable });
    const events = await readLedgerEvents(fs, root, startMs, endMs, portfolio.coverageGaps);
    portfolio.roots.push({ root, total, complete, inProgress, pending, windowEvents: events.length, events });
  }
  return portfolio;
}
