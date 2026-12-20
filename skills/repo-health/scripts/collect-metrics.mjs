// Appends one repository health row to a metrics CSV for the repo-health skill.
// Reads open issues and pull requests through the GitHub CLI (gh), which must be
// installed and logged in. The file is written only after every gh call succeeds.
//
// Usage: node collect-metrics.mjs [--out FILE] [--date YYYY-MM-DD]
// Default FILE: repo-health/metrics-timeseries.csv under the OMC state root, which is
// resolved from the working directory (OMC_STATE_DIR, the .omc-workspace parent, or the git root).
// Merge windows are UTC days: the 7 days that end on --date.
// A gh list that returns the full row limit is incomplete, so it is an error (exit 2) and no row is written.
// A date that already has a row in the file is rejected (exit 2), so each date appears at most once.
// Exit codes: 0 row appended; 2 bad arguments, bad date, duplicate date, gh failure, truncated list, or write failure.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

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
  // merged:>= is a day filter; the exact window is applied below on mergedAt.
  const mergedPulls = ghList([
    'pr', 'list', '--state', 'merged', '--search', `merged:>=${startDay}`, '--json', 'number,createdAt,mergedAt',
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

// The date column is the first field; the header and blank lines are not dates.
function hasDate(out, date) {
  if (!existsSync(out) || statSync(out).size === 0) return false;
  for (const line of readFileSync(out, 'utf8').split(/\r?\n/)) {
    if (!line || line === HEADER) continue;
    if (line.split(',')[0] === date) return true;
  }
  return false;
}

function appendRow(out, row) {
  mkdirSync(dirname(out), { recursive: true });
  const needsHeader = !existsSync(out) || statSync(out).size === 0;
  appendFileSync(out, `${needsHeader ? `${HEADER}\n` : ''}${row}\n`);
}

async function main(argv) {
  try {
    const options = parseArgs(argv);
    const out = options.out ?? join(await resolveOmcStateRoot(process.cwd()), 'repo-health', 'metrics-timeseries.csv');
    if (hasDate(out, options.date)) throw new Error(`date already present in ${out}: ${options.date}`);
    const row = buildRow(options.date);
    appendRow(out, row);
    return 0;
  } catch (error) {
    process.stderr.write(`collect-metrics: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
