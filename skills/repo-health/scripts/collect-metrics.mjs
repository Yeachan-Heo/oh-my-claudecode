// Appends one repository health row to a metrics CSV for the repo-health skill.
// Reads open issues and pull requests through the GitHub CLI (gh), which must be
// installed and logged in. The file is written only after every gh call succeeds.
// A rerun for a date that already has a row replaces that row, so one date is one sample.
//
// Usage: node collect-metrics.mjs [--out FILE] [--date YYYY-MM-DD]
// Default FILE: repo-health/<repository>-<hash>/metrics-timeseries.csv under the OMC state root, which is
// resolved from the working directory (OMC_STATE_DIR, the .omc-workspace parent, or the git root).
// The repository directory uses GH_REPO when it is set and the git root otherwise, so sibling repositories in a shared
// .omc-workspace keep separate series.
// Merge windows are UTC days: the 7 days that end on --date.
// Shared helpers resolve from scripts/lib in the package tree and from hooks/lib in a standalone install.
// A per-series lock serializes the read/replace/write, so parallel collectors keep every date's row.
// A gh list that returns the full row limit is incomplete, so it is an error (exit 2) and no row is written.
// Exit codes: 0 row written; 2 bad arguments, bad date, gh failure, truncated list, or write failure.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// The package tree keeps helpers under scripts/lib; a standalone install copies them under hooks/lib.
const HELPER_BASES = [
  new URL('../../../scripts/lib/', import.meta.url),
  new URL('../../../hooks/lib/', import.meta.url),
];

async function importHelper(name) {
  let lastError;
  for (const base of HELPER_BASES) {
    try {
      return await import(new URL(name, base).href);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const { resolveOmcStateRoot } = await importHelper('state-root.mjs');
const { hardenWindowsExeSearch } = await importHelper('windows-search.mjs');

hardenWindowsExeSearch();

const HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WINDOW_DAYS = 7;
const GH_LIMIT = '1000';

function localToday() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function parseArgs(argv) {
  const options = { out: null, date: localToday() };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === '--out') options.out = value;
    else if (flag === '--date') options.date = value;
    else throw new Error(`unknown argument: ${flag}`);
  }
  return options;
}

// Window start (inclusive) and end (exclusive) in epoch milliseconds, and the first day of the window as YYYY-MM-DD.
function windowBounds(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`invalid --date: ${date}`);
  const startOfDay = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(startOfDay) || new Date(startOfDay).toISOString().slice(0, 10) !== date) {
    throw new Error(`invalid --date: ${date}`);
  }
  const end = startOfDay + DAY_MS;
  const start = end - WINDOW_DAYS * DAY_MS;
  return { start, end, startDay: new Date(start).toISOString().slice(0, 10) };
}

function ghJson(args) {
  const stdout = execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

// gh returns at most `--limit` rows without saying so, so a full page means rows were left out.
function ghList(args) {
  const rows = ghJson([...args, '--limit', GH_LIMIT]);
  if (rows.length >= Number(GH_LIMIT)) {
    throw new Error(`result truncated at ${GH_LIMIT} rows: gh ${args.slice(0, 2).join(' ')} ${args[2] ?? ''}`.trim());
  }
  return rows;
}

// Median of ascending numbers, rounded to one decimal; empty when there are none.
function median(sorted) {
  if (sorted.length === 0) return '';
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return String(Math.round(value * 10) / 10);
}

function buildRow(date) {
  const { start, end, startDay } = windowBounds(date);
  const issues = ghList(['issue', 'list', '--state', 'open', '--json', 'number,labels']);
  const openPulls = ghList(['pr', 'list', '--state', 'open', '--json', 'number']);
  // merged:<range> is a day filter; the exact window is applied below on mergedAt. The upper date bounds the query, so
  // merges after the requested window cannot exhaust the 1000-row limit.
  const mergedPulls = ghList([
    'pr', 'list', '--state', 'merged', '--search', `merged:${startDay}..${date}`, '--json', 'number,createdAt,mergedAt',
  ]);
  const merged = mergedPulls.filter((pull) => {
    if (!pull.mergedAt) return false;
    const mergedAt = Date.parse(pull.mergedAt);
    return mergedAt >= start && mergedAt < end;
  });
  const hours = merged
    .map((pull) => (Date.parse(pull.mergedAt) - Date.parse(pull.createdAt)) / HOUR_MS)
    .sort((a, b) => a - b);
  const untriaged = issues.filter((issue) => issue.labels.length === 0).length;
  return [date, issues.length, openPulls.length, merged.length, median(hours), untriaged].join(',');
}

// Writes the row for its date, replacing an existing row for the same date so a rerun is one sample, not a trend.
// The replacement goes to a sibling file first, so a failed write never truncates the historical series.
function writeRow(out, row) {
  mkdirSync(dirname(out), { recursive: true });
  const date = row.slice(0, row.indexOf(','));
  const lines = existsSync(out) && statSync(out).size > 0 ? readFileSync(out, 'utf8').split(/\r?\n/) : [];
  const rows = lines.filter((line) => line.length > 0 && line !== HEADER);
  const index = rows.findIndex((line) => line.startsWith(`${date},`));
  if (index >= 0) rows[index] = row;
  else rows.push(row);
  const temporary = `${out}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${[HEADER, ...rows].join('\n')}\n`);
    renameSync(temporary, out);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file was not created or is already gone.
    }
    throw error;
  }
}

// One directory per repository: sibling repositories under a shared .omc-workspace resolve to the same state root.
// GH_REPO selects the repository for the gh queries, so it also selects the series when it is set.
function repositoryKey(directory) {
  const target = process.env.GH_REPO?.trim();
  if (target) {
    const name = (target.split('/').pop() || target).replace(/[^a-zA-Z0-9_-]/g, '_') || 'repository';
    return `${name}-${createHash('sha256').update(target).digest('hex').slice(0, 16)}`;
  }
  let root = directory;
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim() || directory;
  } catch {
    // Not a git repository: the working directory itself identifies the series.
  }
  const name = basename(root).replace(/[^a-zA-Z0-9_-]/g, '_') || 'repository';
  return `${name}-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`;
}

// One collector at a time updates a series: read, replace and write must not interleave, or one date's row is lost.
const LOCK_TIMEOUT_MS = 2000;
const LOCK_STALE_MS = 30_000;

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireSeriesLock(file) {
  const lock = `${file}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return () => {
        try {
          unlinkSync(lock);
        } catch {
          // Already removed.
        }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const age = Date.now() - statSync(lock).mtimeMs;
        if (age > LOCK_STALE_MS && !isProcessAlive(Number(readFileSync(lock, 'utf8')))) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        // The lock vanished or is unreadable; retry.
      }
      if (Date.now() >= deadline) throw new Error(`metrics series is locked: ${lock}`);
      Atomics.wait(sleeper, 0, 0, 25);
    }
  }
}

async function main(argv) {
  try {
    const options = parseArgs(argv);
    const row = buildRow(options.date);
    const out = options.out
      ?? join(await resolveOmcStateRoot(process.cwd()), 'repo-health', repositoryKey(process.cwd()), 'metrics-timeseries.csv');
    const release = acquireSeriesLock(out);
    try {
      writeRow(out, row);
    } finally {
      release();
    }
    return 0;
  } catch (error) {
    process.stderr.write(`collect-metrics: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
