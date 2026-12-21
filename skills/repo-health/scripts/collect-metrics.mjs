// Appends one repository health row to a metrics CSV for the repo-health skill.
// Reads open issues and pull requests through the GitHub CLI (gh), which must be
// installed and logged in. The file is written only after every gh call succeeds.
//
// Usage: node collect-metrics.mjs [--out FILE] [--date YYYY-MM-DD]
// Default FILE: repo-health/<repo-id>/metrics-timeseries.csv under the OMC state root, which is
// resolved from the working directory (OMC_STATE_DIR, the .omc-workspace parent, or the git root).
// <repo-id> is derived from the gh-selected GitHub repository (host/owner/name), so different repositories sharing a state root stay separate.
// Merge windows are UTC days: the 7 days that end on --date. The default --date is today in UTC.
// A gh list that returns the full row limit is incomplete, so it is an error (exit 2) and no row is written.
// Exit codes: 0 row appended; 2 bad arguments, bad date, gh failure, truncated list, or write failure.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WINDOW_DAYS = 7;
const GH_LIMIT = '1000';

function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

function resolveGhRepo() {
  const info = ghJson(['repo', 'view', '--json', 'nameWithOwner,url']);
  if (typeof info?.nameWithOwner !== 'string' || typeof info?.url !== 'string') {
    throw new Error('gh repo view returned an incomplete repository');
  }
  const host = new URL(info.url).host;
  return { spec: `${host}/${info.nameWithOwner}`, host, nameWithOwner: info.nameWithOwner };
}

function repoIdentity(repo) {
  const normalized = `${repo.host}/${repo.nameWithOwner}`.toLowerCase();
  const name = normalized.replace(/[^a-z0-9_-]/g, '_') || 'repo';
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 8);
  return `${name}-${hash}`;
}

function parseArgs(argv) {
  const options = { out: null, date: utcToday() };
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

function buildRow(date, repoSpec) {
  const { start, end, startDay } = windowBounds(date);
  const issues = ghList(['issue', 'list', '--state', 'open', '--json', 'number,labels', '--repo', repoSpec]);
  const openPulls = ghList(['pr', 'list', '--state', 'open', '--json', 'number', '--repo', repoSpec]);
  // merged: is a day range filter; the exact UTC window is applied below on mergedAt.
  const mergedPulls = ghList([
    'pr', 'list', '--state', 'merged', '--search', `merged:${startDay}..${date}`, '--json', 'number,createdAt,mergedAt', '--repo', repoSpec,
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

function randomToken() {
  return `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function createLockFile(path) {
  const token = randomToken();
  const temp = `${path}.${token}.tmp`;
  writeFileSync(temp, token);
  try {
    try {
      linkSync(temp, path);
    } catch (error) {
      if (error.code === 'EEXIST') return null;
      throw error;
    }
    return token;
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}

function isOwnedLock(path, token) {
  try {
    return readFileSync(path, 'utf8') === token;
  } catch {
    return false;
  }
}

function releaseLockFile(path, token) {
  if (!isOwnedLock(path, token)) return;
  try { unlinkSync(path); } catch {}
}

function isStaleLock(path) {
  try {
    return Date.now() - statSync(path).mtimeMs > 30000;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Renames a lock out of the way atomically, discards it only if it is stale, and restores it if a concurrent reclaimer moved a fresh replacement.
function takeOverStaleLock(path) {
  const tomb = `${path}.tomb-${randomToken()}`;
  try {
    renameSync(path, tomb);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    if (isStaleLock(tomb)) return;
    try {
      linkSync(tomb, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  } finally {
    try { unlinkSync(tomb); } catch {}
  }
}

function reclaimStaleLock(lockPath) {
  const reapPath = `${lockPath}.reap`;
  if (isStaleLock(reapPath)) takeOverStaleLock(reapPath);
  const reapToken = createLockFile(reapPath);
  if (!reapToken) return;
  try {
    if (!isOwnedLock(reapPath, reapToken)) return;
    if (isStaleLock(lockPath)) takeOverStaleLock(lockPath);
  } finally {
    releaseLockFile(reapPath, reapToken);
  }
}

function acquireFileLock(lockPath) {
  const deadline = Date.now() + 5000;
  const waitState = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    const token = createLockFile(lockPath);
    if (token) return token;
    if (isStaleLock(lockPath)) reclaimStaleLock(lockPath);
    if (Date.now() >= deadline) throw new Error(`timed out waiting for lock: ${lockPath}`);
    Atomics.wait(waitState, 0, 0, 10);
  }
}

function fileEndsWithNewline(path, size) {
  if (size === 0) return true;
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(1);
    readSync(fd, buffer, 0, 1, size - 1);
    return buffer[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

function appendRow(out, row) {
  mkdirSync(dirname(out), { recursive: true });
  const lockPath = `${out}.lock`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = acquireFileLock(lockPath);
    try {
      if (!isOwnedLock(lockPath, token)) continue;
      const existed = existsSync(out);
      const before = existed ? statSync(out).size : 0;
      const needsHeader = !existed || before === 0;
      const separator = existed && !needsHeader && !fileEndsWithNewline(out, before) ? '\n' : '';
      try {
        appendFileSync(out, `${needsHeader ? `${HEADER}\n` : separator}${row}\n`);
      } catch (error) {
        try {
          if (existed) truncateSync(out, before);
          else unlinkSync(out);
        } catch {}
        throw error;
      }
      return;
    } finally {
      releaseLockFile(lockPath, token);
    }
  }
  throw new Error(`could not hold file lock: ${lockPath}`);
}

async function main(argv) {
  try {
    const options = parseArgs(argv);
    const repo = resolveGhRepo();
    const row = buildRow(options.date, repo.spec);
    const out = options.out ?? join(await resolveOmcStateRoot(process.cwd()), 'repo-health', repoIdentity(repo), 'metrics-timeseries.csv');
    appendRow(out, row);
    return 0;
  } catch (error) {
    process.stderr.write(`collect-metrics: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
