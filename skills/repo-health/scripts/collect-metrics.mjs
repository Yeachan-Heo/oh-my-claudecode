// Appends one repository health row to a metrics CSV for the repo-health skill.
// Reads open issues and pull requests through the GitHub CLI (gh), which must be
// installed and logged in. The file is written only after every gh call succeeds.
//
// Usage: node collect-metrics.mjs [--out FILE] [--date YYYY-MM-DD]
// Default FILE: repo-health/<repository-id>/metrics-timeseries.csv under the OMC state root, which is
// resolved from the working directory (OMC_STATE_DIR, the .omc-workspace parent, or the git root).
// The repository id keeps sibling repositories that share a workspace state root separate.
// Merge windows are UTC days: the 7 days that end on --date.
// A gh list that returns the full row limit is incomplete, so it is an error (exit 2) and no row is written.
// A date that already has a row in the file is rejected (exit 2), so each date appears at most once.
// Exit codes: 0 row appended; 2 bad arguments, bad date, duplicate date, gh failure, truncated list, or write failure.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

async function loadHelper(name) {
  for (const directory of [
    join(SCRIPT_DIR, '..', '..', '..', 'scripts', 'lib'),
    join(SCRIPT_DIR, '..', '..', '..', 'hooks', 'lib'),
  ]) {
    const path = join(directory, name);
    if (existsSync(path)) return import(pathToFileURL(path).href);
  }
  throw new Error(`missing helper: ${name}`);
}

const { resolveOmcStateRoot } = await loadHelper('state-root.mjs');
const { withStateFileLockSync } = await loadHelper('state-lock.mjs');
const { hardenWindowsExeSearch } = await loadHelper('windows-search.mjs');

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

function gitText(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
    }).trim();
  } catch {
    return '';
  }
}

// Canonical host/owner/repo for URLs, scp-like remotes, and GH_REPO values.
function canonicalRepository(value, defaultHost) {
  const trimmed = value.trim();
  if (!trimmed) return '';
  let host = '';
  let path = '';
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
  if (scp) {
    host = scp[1];
    path = scp[2];
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      host = url.hostname;
      path = url.pathname;
    } catch {
      return '';
    }
  } else {
    const parts = trimmed.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length === 2) {
      host = defaultHost;
      path = parts.join('/');
    } else if (parts.length === 3) {
      host = parts[0];
      path = parts.slice(1).join('/');
    } else {
      return '';
    }
  }
  const segments = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/').filter(Boolean);
  if (!host || segments.length < 2) return '';
  return `${host.toLowerCase()}/${segments.slice(-2).join('/').toLowerCase()}`;
}

function identifierFromCanonical(canonical) {
  const name = canonical.split('/').pop().replace(/[^a-zA-Z0-9_-]/g, '_') || 'repo';
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return `${name}-${hash}`;
}

function readRemotes(gitRoot) {
  const remotes = new Map();
  for (const line of gitText(['remote', '-v'], gitRoot).split('\n')) {
    const match = /^(.+?)\t(.+?)\s+\((fetch|push)\)$/.exec(line);
    if (!match) continue;
    const [, name, url, kind] = match;
    const entry = remotes.get(name) ?? { name, fetchUrl: '', pushUrl: '', resolved: '' };
    if (kind === 'fetch' && !entry.fetchUrl) entry.fetchUrl = url;
    if (kind === 'push' && !entry.pushUrl) entry.pushUrl = url;
    remotes.set(name, entry);
  }
  for (const line of gitText(['config', '--get-regexp', '^remote\\..*\\.gh-resolved$'], gitRoot).split('\n')) {
    const space = line.indexOf(' ');
    if (space < 0) continue;
    const resolved = line.slice(space + 1).trim();
    const match = /^remote\.(.+)\.gh-resolved$/.exec(line.slice(0, space));
    if (!match) continue;
    const entry = remotes.get(match[1]);
    if (entry) entry.resolved = resolved;
  }
  return [...remotes.values()];
}

function remoteSortScore(name) {
  switch (name.toLowerCase()) {
    case 'upstream': return 3;
    case 'github': return 2;
    case 'origin': return 1;
    default: return 0;
  }
}

// Resolve the effective gh repository once: GH_REPO, then gh-resolved remotes,
// then gh's remote order. That same repository is passed to every gh query.
function effectiveGhRepository(cwd) {
  const defaultHost = (process.env.GH_HOST || 'github.com').trim().toLowerCase() || 'github.com';
  const ghRepo = canonicalRepository(process.env.GH_REPO || '', defaultHost);
  if (ghRepo) return { id: identifierFromCanonical(ghRepo), repo: ghRepo };
  const gitRoot = gitText(['rev-parse', '--show-toplevel'], cwd);
  if (!gitRoot) return { id: 'non-git', repo: '' };
  const remotes = readRemotes(gitRoot)
    .map((remote) => ({
      ...remote,
      canonical: canonicalRepository(remote.fetchUrl, defaultHost) || canonicalRepository(remote.pushUrl, defaultHost),
    }))
    .filter((remote) => remote.canonical)
    .sort((left, right) => remoteSortScore(right.name) - remoteSortScore(left.name));
  const selected = remotes.find((remote) => remote.resolved);
  if (selected) {
    if (selected.resolved === 'base') {
      return { id: identifierFromCanonical(selected.canonical), repo: selected.canonical };
    }
    const resolved = canonicalRepository(selected.resolved, selected.canonical.split('/')[0]);
    if (resolved) return { id: identifierFromCanonical(resolved), repo: resolved };
    return { id: identifierFromCanonical(selected.canonical), repo: selected.canonical };
  }
  if (remotes.length > 0) {
    return { id: identifierFromCanonical(remotes[0].canonical), repo: remotes[0].canonical };
  }
  const commonDir = gitText(['rev-parse', '--path-format=absolute', '--git-common-dir'], gitRoot);
  const primaryRoot = basename(commonDir) === '.git'
    && !commonDir.includes('/.git/modules/')
    && dirname(commonDir) !== gitRoot
    ? dirname(commonDir)
    : gitRoot;
  const source = gitText(['remote', 'get-url', 'origin'], gitRoot) || primaryRoot;
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return { id: `${basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_') || 'repo'}-${hash}`, repo: '' };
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

function buildRow(date, repo) {
  const { start, end, startDay } = windowBounds(date);
  const repoArgs = repo ? ['--repo', repo] : [];
  const issues = ghList(['issue', 'list', ...repoArgs, '--state', 'open', '--json', 'number,labels']);
  const openPulls = ghList(['pr', 'list', ...repoArgs, '--state', 'open', '--json', 'number']);
  // Date search bounds the merged window on both sides; the exact window is applied below on mergedAt.
  const mergedPulls = ghList([
    'pr', 'list', ...repoArgs, '--state', 'merged', '--search', `merged:${startDay}..${date}`, '--json', 'number,createdAt,mergedAt',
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
  const empty = !existsSync(out) || statSync(out).size === 0;
  const existing = empty ? '' : readFileSync(out, 'utf8');
  const prefix = empty ? `${HEADER}\n` : existing.endsWith('\n') ? '' : '\n';
  appendFileSync(out, `${prefix}${row}\n`);
}

async function main(argv) {
  try {
    const options = parseArgs(argv);
    const repository = effectiveGhRepository(process.cwd());
    const out = options.out
      ?? join(await resolveOmcStateRoot(process.cwd()), 'repo-health', repository.id, 'metrics-timeseries.csv');
    if (hasDate(out, options.date)) throw new Error(`date already present in ${out}: ${options.date}`);
    const row = buildRow(options.date, repository.repo);
    mkdirSync(dirname(out), { recursive: true });
    const locked = withStateFileLockSync(out, () => {
      if (hasDate(out, options.date)) return 'duplicate';
      appendRow(out, row);
      return 'appended';
    });
    if (!locked.acquired) throw new Error(`could not lock ${out}`);
    if (locked.value === 'duplicate') throw new Error(`date already present in ${out}: ${options.date}`);
    return 0;
  } catch (error) {
    process.stderr.write(`collect-metrics: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
