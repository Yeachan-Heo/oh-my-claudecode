// Appends one repository health row to a metrics CSV for the repo-health skill.
// Reads open issues and pull requests through the GitHub CLI (gh), which must be
// installed and logged in. The file is written only after every gh call succeeds.
//
// Usage: node collect-metrics.mjs [--out FILE] [--date YYYY-MM-DD]
// Default FILE: repo-health/<host>__<owner>__<repo>/metrics-timeseries.csv under the OMC state root, where
// <host>__<owner>__<repo> is derived from the repository URL reported by `gh repo view` (GH_REPO when set, otherwise
// the local repository) and the state root is resolved from the working directory (OMC_STATE_DIR, the .omc-workspace
// parent, or the git root). Including the host keeps identical owner/repo paths on different GitHub hosts separate.
// Merge windows are UTC days: the 7 days that end on --date.
// A gh list that returns the full row limit is incomplete, so it is an error (exit 2) and no row is written.
// Exit codes: 0 row appended; 2 bad arguments, bad date, gh failure, truncated list, or write failure.

import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WINDOW_DAYS = 7;
const GH_LIMIT = '1000';
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;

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

function ghText(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1024 * 1024,
  }).trim();
}

// Repository identity used to keep each repository's series separate in a shared workspace state root.
function repositoryKey() {
  const repoUrl = ghText(['repo', 'view', '--json', 'url', '--jq', '.url']);
  let url;
  try {
    url = new URL(repoUrl);
  } catch {
    throw new Error(`unexpected repository url from gh: ${repoUrl}`);
  }
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:')
    || host === ''
    || !/^[A-Za-z0-9.-]+$/.test(host)
    || parts.length !== 2
    || parts.some((part) => part === '.' || part === '..' || !/^[A-Za-z0-9_.-]+$/.test(part))
  ) {
    throw new Error(`unexpected repository url from gh: ${repoUrl}`);
  }
  return [host, ...parts].join('__');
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
  // A bounded search keeps later merges from consuming the row limit; the exact window is applied below on mergedAt.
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

function appendRow(out, row) {
  mkdirSync(dirname(out), { recursive: true });
  const lockPath = `${out}.lock`;
  const reclaimPath = `${lockPath}.reclaim`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      closeSync(openSync(lockPath, 'wx'));
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        stale = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
      } catch {
        // Missing metadata (including a dangling symlink) must still respect the deadline.
      }
      if (stale) {
        let reclaimFd;
        try {
          reclaimFd = openSync(reclaimPath, 'wx');
        } catch (reclaimError) {
          if (reclaimError?.code !== 'EEXIST') throw reclaimError;
          reclaimFd = undefined;
        }
        if (reclaimFd !== undefined) {
          try {
            let stillStale = false;
            try {
              stillStale = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
            } catch {
              // Leave a missing or unreadable lock to the deadline path.
            }
            if (stillStale) {
              try {
                unlinkSync(lockPath);
              } catch (unlinkError) {
                if (unlinkError?.code !== 'ENOENT') throw unlinkError;
              }
            }
          } finally {
            closeSync(reclaimFd);
            try {
              unlinkSync(reclaimPath);
            } catch {
              // The reclamation lock may already be gone.
            }
          }
          continue;
        }
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${lockPath}`);
      Atomics.wait(sleeper, 0, 0, 25);
    }
  }
  try {
    const needsHeader = !existsSync(out) || statSync(out).size === 0;
    appendFileSync(out, `${needsHeader ? `${HEADER}\n` : ''}${row}\n`);
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // The lock file may already be gone.
    }
  }
}

async function main(argv) {
  try {
    const options = parseArgs(argv);
    const row = buildRow(options.date);
    const root = await resolveOmcStateRoot(process.cwd());
    const out = options.out ?? join(root, 'repo-health', repositoryKey(), 'metrics-timeseries.csv');
    appendRow(out, row);
    return 0;
  } catch (error) {
    process.stderr.write(`collect-metrics: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
