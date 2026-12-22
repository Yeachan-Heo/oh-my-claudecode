// Appends one repository health row to a metrics CSV for the repo-health skill.
// Reads open issues and pull requests through the GitHub CLI (gh), which must be
// installed and logged in. The file is written only after every gh call succeeds.
//
// Usage: node collect-metrics.mjs [--out FILE] [--date YYYY-MM-DD]
// Default --date: the last completed UTC day, so its seven-day window is complete.
// Default FILE: repo-health/<repository-id>/metrics-timeseries.csv under the OMC state root, which is
// resolved from the working directory (OMC_STATE_DIR, the .omc-workspace parent, or the git root).
// <repository-id> follows the repository gh queries: GH_REPO when set (OWNER/REPO, HOST/OWNER/REPO, a repository URL or
// the scp form git@HOST:OWNER/REPO.git, each resolved by `gh repo view`; an unqualified OWNER/REPO takes GH_HOST, and without
// GH_HOST the host gh selects; the forms give the same series for the same host; the key is the lowercase form), else the repository `gh repo view` reports (so `gh repo set-default` is honored),
// else the Git top-level directory name and a short hash of its path, so repositories that share one workspace
// state root keep separate series. The collector prints the written file on success.
// Merge windows are UTC days: the 7 days that end on --date.
// A rerun for a date that already has a row replaces that row atomically, so one date stays one sample.
// A gh list that returns the full row limit is incomplete, so it is an error (exit 2) and no row is written.
// Exit codes: 0 row written; 2 bad arguments, bad date, gh failure, truncated list, or write failure.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Shared helpers live in scripts/lib in a checkout or plugin install, and in hooks/lib in a standalone install.
async function loadSharedHelper(name) {
  const [url] = ['../../../scripts/lib', '../../../hooks/lib']
    .map((dir) => new URL(`${dir}/${name}`, import.meta.url))
    .filter((candidate) => existsSync(fileURLToPath(candidate)));
  if (!url) throw new Error(`shared helper not found: ${name}`);
  return import(url.href);
}

const { atomicWriteFileSync, ensureDirSync, withStateFileLockSync } = await loadSharedHelper('atomic-write.mjs');
const { resolveOmcStateRoot } = await loadSharedHelper('state-root.mjs');
const { hardenWindowsExeSearch } = await loadSharedHelper('windows-search.mjs');

hardenWindowsExeSearch();

const HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WINDOW_DAYS = 7;
const GH_LIMIT = '1000';
// A concurrent collector holds the series lock only for one read and one atomic write, so wait longer than the
// default before giving up: a parallel backfill then queues instead of failing with exit 2.
const LOCK_ATTEMPTS = 200;

// The window of this date ends at the UTC midnight that has most recently passed.
function lastCompletedUtcDay() {
  return new Date(Date.now() - DAY_MS).toISOString().slice(0, 10);
}

function parseArgs(argv) {
  const options = { out: null, date: lastCompletedUtcDay() };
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

// The Git top-level of the measured repository, or the working directory outside Git.
function repositoryRoot(directory) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    if (top) return top;
  } catch {
    // Not a Git repository: key the series by the working directory.
  }
  return resolve(directory);
}

// Splits a repository reference into its host (null when it has none) and owner/repo path. Accepts a URL, the scp form
// `[user@]host:owner/repo`, `HOST/OWNER/REPO`, `HOST:PORT/OWNER/REPO` and `OWNER/REPO`. A URL and a HOST:PORT keep the port in the host. User information, a
// `.git` suffix and trailing slashes are dropped. Returns null when the value is not a repository reference.
function parseRepoRef(value) {
  if (typeof value !== 'string') return null;
  const url = value.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/*$/i);
  if (url) return { host: url[1], path: `${url[2]}/${url[3]}` };
  const match = value.match(/^(?:[^/@:]*@)?(?:([^/:]+)(?::(\d+))?[/:])?([^/:]+)\/([^/]+?)(?:\.git)?\/*$/i);
  if (!match) return null;
  return { host: match[1] ? (match[2] ? `${match[1]}:${match[2]}` : match[1]) : null, path: `${match[3]}/${match[4]}` };
}

// The HOST/OWNER/REPO that `gh repo view` reports; with a target, gh resolves it against the effective default host.
// A reply without a host is no answer.
function viewRepo(repo) {
  try {
    const args = repo ? ['repo', 'view', repo, '--json', 'url'] : ['repo', 'view', '--json', 'url'];
    const ref = parseRepoRef(ghJson(args).url);
    return ref?.host ? `${ref.host}/${ref.path}` : null;
  } catch {
    return null;
  }
}

// The repository gh will query, as [HOST/]OWNER/REPO. GH_REPO overrides the local checkout, and a local checkout falls
// back to the repository gh reports, which follows `gh repo set-default`. A GH_REPO reference keeps the host it names;
// an unqualified one takes GH_HOST, and without GH_HOST gh picks the host. Every reference goes through `gh repo view`,
// which resolves renamed repositories too. Without a gh answer, the reference itself names the target on its host.
function ghTarget() {
  const ghRepo = process.env.GH_REPO?.trim();
  if (!ghRepo) return viewRepo(null);
  const ref = parseRepoRef(ghRepo) ?? { host: null, path: ghRepo };
  const host = ref.host ?? (process.env.GH_HOST?.trim() || null);
  return viewRepo(host ? `${host}/${ref.path}` : ref.path) ?? `${host ?? 'github.com'}/${ref.path}`;
}

// The series identity follows the repository gh queries: GH_REPO overrides the local checkout. The target is keyed in
// lowercase: gh reports its own letter case, a typed GH_REPO may differ, and both must give one series.
function seriesIdentity(directory) {
  const target = ghTarget()?.toLowerCase();
  if (target) return { key: `gh:${target}`, name: target.replace(/[^a-z0-9_-]+/g, '_') };
  const root = repositoryRoot(directory);
  return { key: root, name: basename(root) };
}

// A stable, readable directory name for one repository inside a state root that sibling repositories share.
function seriesDirectory(identity) {
  const name = identity.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-60) || 'repository';
  return `${name}-${createHash('sha256').update(identity.key).digest('hex').slice(0, 16)}`;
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
  // `merged:start..date` bounds the remote search to the window; the exact window is applied below on mergedAt.
  const mergedPulls = ghList([
    'pr', 'list', '--state', 'merged', '--search', `merged:${startDay}..${date}`, '--json', 'number,createdAt,mergedAt',
  ]);
  const merged = mergedPulls.filter((pull) => {
    const mergedAt = Date.parse(pull.mergedAt);
    return mergedAt >= start && mergedAt < end;
  });
  const hours = merged
    .map((pull) => (Date.parse(pull.mergedAt) - Date.parse(pull.createdAt)) / HOUR_MS)
    .sort((a, b) => a - b);
  const untriaged = issues.filter((issue) => issue.labels.length === 0).length;
  return [date, issues.length, openPulls.length, merged.length, median(hours), untriaged].join(',');
}

// Replace the row of an existing date so a rerun leaves one sample per date; append otherwise.
// The lock covers the whole read-modify-write, so concurrent collectors cannot drop each other's dates.
function writeRow(out, row) {
  ensureDirSync(dirname(out));
  const lock = withStateFileLockSync(out, () => {
    const date = row.split(',', 1)[0];
    const lines = existsSync(out) && statSync(out).size > 0 ? readFileSync(out, 'utf8').trimEnd().split('\n') : [HEADER];
    const index = lines.findIndex((line) => line.split(',', 1)[0] === date);
    if (index === -1) lines.push(row);
    else lines[index] = row;
    atomicWriteFileSync(out, `${lines.join('\n')}\n`);
  }, false, LOCK_ATTEMPTS);
  if (!lock.acquired) throw new Error(`could not lock ${out}`);
}

async function main(argv) {
  try {
    const options = parseArgs(argv);
    const row = buildRow(options.date);
    const out = options.out ?? join(
      await resolveOmcStateRoot(process.cwd()),
      'repo-health',
      seriesDirectory(seriesIdentity(process.cwd())),
      'metrics-timeseries.csv',
    );
    writeRow(out, row);
    process.stdout.write(`${out}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`collect-metrics: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
