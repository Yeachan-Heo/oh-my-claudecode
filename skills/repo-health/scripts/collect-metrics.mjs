// Appends one repository health row to a metrics CSV for the repo-health skill.
// Reads open issues and pull requests through the GitHub CLI (gh), which must be
// installed and logged in. The file is written only after every gh call succeeds.
//
// Usage: node collect-metrics.mjs [--out FILE] [--date YYYY-MM-DD]
// Default FILE: repo-health/<repository>/metrics-timeseries.csv under the OMC state root, which is
// resolved from the working directory (OMC_STATE_DIR, the .omc-workspace parent, or the git root).
// The repository directory keeps sibling repositories apart in a shared multi-repo workspace state root.
// Default --date: the current UTC date. Merge windows are UTC days: the 7 days that end on --date.
// A repeat run for a date replaces that date's row instead of appending a duplicate.
// A gh list that returns the full row limit is incomplete, so it is an error (exit 2) and no row is written.
// Exit codes: 0 row written; 2 bad arguments, bad date, gh failure, truncated list, or write failure.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WINDOW_DAYS = 7;
const GH_LIMIT = '1000';
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 2_000;
const LOCK_RETRY_MS = 50;

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin fallback */ }
  }
}

function lockOwnerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function lockIdentity(path) {
  try {
    const stats = statSync(path, { bigint: true });
    return stats.isFile() ? { dev: stats.dev, ino: stats.ino } : null;
  } catch {
    return null;
  }
}

function sameLockIdentity(a, b) {
  if (!a || !b || a.ino !== b.ino) return false;
  if (process.platform === 'win32' && (a.dev === 0n || b.dev === 0n)) return true;
  return a.dev === b.dev;
}

function inspectLock(lockPath) {
  const before = lockIdentity(lockPath);
  if (!before) return null;
  let raw;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch {
    return null;
  }
  const after = lockIdentity(lockPath);
  if (!after || !sameLockIdentity(before, after)) return null;
  let owner = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') owner = parsed;
  } catch {
    // An old lock may be malformed; it is stale once its age passes.
  }
  return { identity: after, raw, owner };
}

function readStaleLock(lockPath) {
  const observed = inspectLock(lockPath);
  if (!observed) return null;
  try {
    if (Date.now() - statSync(lockPath).mtimeMs < LOCK_STALE_MS) return null;
  } catch {
    return null;
  }
  if (observed.owner && lockOwnerAlive(observed.owner.pid)) return null;
  return observed;
}

function tryReapStaleLock(lockPath) {
  const guardPath = `${lockPath}.reap`;
  let guardFd;
  try {
    guardFd = openSync(guardPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        if (Date.now() - statSync(guardPath).mtimeMs > LOCK_STALE_MS) unlinkSync(guardPath);
      } catch {
        // Another process reaped or released the guard first.
      }
    }
    return false;
  }
  try {
    writeSync(guardFd, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
    const observed = readStaleLock(lockPath);
    if (!observed) return false;
    const current = inspectLock(lockPath);
    if (!current || !sameLockIdentity(current.identity, observed.identity) || current.raw !== observed.raw) return false;
    try {
      unlinkSync(lockPath);
      return true;
    } catch (error) {
      return error?.code === 'ENOENT';
    }
  } finally {
    try { closeSync(guardFd); } catch { /* already closed */ }
    try { unlinkSync(guardPath); } catch { /* guard already gone */ }
  }
}

function acquireSeriesLock(lockPath) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
      } finally {
        closeSync(fd);
      }
      return () => {
        try { unlinkSync(lockPath); } catch { /* lock already gone */ }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (tryReapStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) throw new Error(`timed out waiting for series lock: ${lockPath}`);
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

function utcToday() {
  return new Date().toISOString().slice(0, 10);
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

function gitText(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
  } catch {
    return '';
  }
}

// Stable repository identity from the effective GitHub repository: GH_REPO when set, else the origin URL
// (or the primary repository root when there is no remote).
function repositoryIdentity(cwd) {
  const ghRepo = process.env.GH_REPO?.trim();
  if (ghRepo) {
    const name = ghRepo.split('/').filter(Boolean).pop() ?? ghRepo;
    const dirName = name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const hash = createHash('sha256').update(`GH_REPO:${ghRepo}`).digest('hex').slice(0, 16);
    return `${dirName}-${hash}`;
  }
  const gitRoot = gitText(['rev-parse', '--show-toplevel'], cwd);
  let primaryRoot = gitRoot;
  let source = gitRoot;
  if (gitRoot) {
    const commonDir = gitText(['rev-parse', '--path-format=absolute', '--git-common-dir'], gitRoot);
    if (basename(commonDir) === '.git' && !commonDir.includes('/.git/modules/')) primaryRoot = dirname(commonDir);
    source = gitText(['remote', 'get-url', 'origin'], gitRoot) || primaryRoot;
  } else {
    primaryRoot = resolve(cwd);
    source = primaryRoot;
  }
  const dirName = basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_');
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return `${dirName}-${hash}`;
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
  // The remote search is bounded to the window days, so older weeks are not blocked by later merges; the exact
  // window is applied below on mergedAt.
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
  const release = acquireSeriesLock(`${out}.lock`);
  try {
    const existing = existsSync(out) ? readFileSync(out, 'utf8') : '';
    const lines = existing.trimEnd() === '' ? [] : existing.trimEnd().split('\n');
    const hasHeader = lines[0] === HEADER;
    const data = hasHeader ? lines.slice(1) : lines;
    const date = row.split(',', 1)[0];
    let replaced = false;
    const rows = [];
    for (const line of data) {
      if (line.split(',', 1)[0] === date) {
        if (!replaced) {
          rows.push(row);
          replaced = true;
        }
      } else {
        rows.push(line);
      }
    }
    if (!replaced) rows.push(row);
    const header = hasHeader || lines.length === 0 ? `${HEADER}\n` : '';
    const next = `${header}${rows.map((line) => `${line}\n`).join('')}`;
    const temp = `${out}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(temp, next);
      renameSync(temp, out);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* no temp to remove */ }
      throw error;
    }
  } finally {
    release();
  }
}

async function main(argv) {
  try {
    const options = parseArgs(argv);
    const row = buildRow(options.date);
    const cwd = process.cwd();
    const out = options.out ?? join(await resolveOmcStateRoot(cwd), 'repo-health', repositoryIdentity(cwd), 'metrics-timeseries.csv');
    appendRow(out, row);
    return 0;
  } catch (error) {
    process.stderr.write(`collect-metrics: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
