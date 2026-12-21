// Appends one repository health row to a metrics CSV for the repo-health skill.
// Reads open issues and pull requests through the GitHub CLI (gh), which must be
// installed and logged in. The file is written only after every gh call succeeds.
//
// Usage: node collect-metrics.mjs [--out FILE] [--date YYYY-MM-DD]
// Default --date: the last completed UTC day, so its seven-day window is complete.
// Default FILE: repo-health/<repository-id>/metrics-timeseries.csv under the OMC state root, which is
// resolved from the working directory (OMC_STATE_DIR, the .omc-workspace parent, or the git root).
// The repository id keeps sibling repositories that share a workspace state root separate.
// Merge windows are UTC days: the 7 days that end on --date.
// A gh list that returns the full row limit is incomplete, so it is an error (exit 2) and no row is written.
// A rerun for a date that already has a row replaces that row atomically, so one date stays one sample.
// Exit codes: 0 row written; 2 bad arguments, bad date, gh failure, truncated list, lock acquisition failure, or write failure.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

async function loadHelper(name) {
  for (const directory of [
    join(SCRIPT_DIR, 'lib'),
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
const { atomicWriteFileSync } = await loadHelper('atomic-write.mjs');
const { hardenWindowsExeSearch } = await loadHelper('windows-search.mjs');

hardenWindowsExeSearch();

const HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WINDOW_DAYS = 7;
const GH_LIMIT = '1000';
const LOCK_ATTEMPTS = 200;
const SUPPORTED_REMOTE_PROTOCOLS = new Set(['ssh:', 'git+ssh:', 'git:', 'http:', 'git+https:', 'https:']);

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

function normalizeGhHost(host) {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return '';
  let hostname = trimmed;
  let port = '';
  const portMatch = /^(.+?)(:\d+)$/.exec(trimmed);
  if (portMatch) {
    hostname = portMatch[1];
    port = portMatch[2];
  }
  if (hostname.endsWith('.github.com')) hostname = 'github.com';
  else if (hostname.endsWith('.github.localhost')) hostname = 'github.localhost';
  else if (hostname.endsWith('.ghe.com')) {
    const before = hostname.slice(0, -'.ghe.com'.length);
    const dot = before.lastIndexOf('.');
    hostname = `${dot >= 0 ? before.slice(dot + 1) : before}.ghe.com`;
  }
  return `${hostname}${port}`;
}

function ghConfigDir() {
  if (process.env.GH_CONFIG_DIR) return process.env.GH_CONFIG_DIR;
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, 'gh');
  if (process.platform === 'win32' && process.env.AppData) return join(process.env.AppData, 'GitHub CLI');
  return join(homedir(), '.config', 'gh');
}

function configuredGhHosts() {
  const file = join(ghConfigDir(), 'hosts.yml');
  if (!existsSync(file)) return [];
  try {
    const hosts = [];
    const content = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    for (const line of content.split(/\r?\n/)) {
      const match = /^([^\s#][^\n]*?):\s*(?:\{.*\})?\s*(?:#.*)?$/.exec(line);
      if (!match) continue;
      const host = match[1].trim().replace(/^['"]|['"]$/g, '');
      if (host) hosts.push(host);
    }
    return hosts;
  } catch {
    return [];
  }
}

function ghDefaultHost() {
  const envHost = (process.env.GH_HOST || '').trim();
  if (envHost) return { host: normalizeGhHost(envHost), source: 'env' };
  const hosts = configuredGhHosts();
  if (hosts.length === 1) return { host: normalizeGhHost(hosts[0]), source: 'config' };
  return { host: 'github.com', source: 'default' };
}

function canonicalFromParts(host, path) {
  const normalizedHost = normalizeGhHost(host);
  if (!normalizedHost || !/^[a-z0-9.-]+(?::\d+)?$/.test(normalizedHost)) return '';
  const segments = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
  if (segments.length !== 2 || segments.some((segment) => !/^[a-z0-9._-]+$/i.test(segment) || segment === '.' || segment === '..')) return '';
  return `${normalizedHost}/${segments.join('/').toLowerCase()}`;
}

// Explicit GH_REPO / gh-resolved selectors accept [HOST/]OWNER/REPO plus supported repository URLs.
function canonicalRepositorySelector(value, defaultHost) {
  const trimmed = value.trim();
  if (!trimmed || /^[./\\~]/.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return canonicalGitRemote(trimmed);
  const parts = trimmed.replace(/\/+$/g, '').split('/');
  if (parts.length === 2 && parts[0].includes(':')) return canonicalGitRemote(trimmed);
  if (parts.length < 2 || parts.length > 3) return '';
  const host = parts.length === 2 ? defaultHost : parts[0];
  return canonicalFromParts(host, parts.slice(-2).join('/'));
}

function hasUrlDotSegments(rawUrl) {
  const afterScheme = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const pathStart = afterScheme.search(/[/?#]/);
  if (pathStart < 0 || afterScheme[pathStart] !== '/') return false;
  const rawPath = afterScheme.slice(pathStart).replace(/[?#].*$/, '');
  return rawPath.split('/').some((segment) => {
    if (!segment) return false;
    try {
      const decoded = decodeURIComponent(segment);
      return decoded === '.' || decoded === '..';
    } catch {
      return true;
    }
  });
}

// Git remotes must use URL or scp-like syntax; filesystem paths are not repo slugs.
function canonicalGitRemote(value) {
  const trimmed = value.trim();
  if (!trimmed || /^[./\\~]/.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    if (hasUrlDotSegments(trimmed)) return '';
    try {
      const url = new URL(trimmed);
      if (!SUPPORTED_REMOTE_PROTOCOLS.has(url.protocol)) return '';
      return canonicalFromParts(url.hostname, decodeURIComponent(url.pathname));
    } catch {
      return '';
    }
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
  if (!scp) return '';
  try {
    return canonicalFromParts(scp[1], decodeURIComponent(scp[2]));
  } catch {
    return '';
  }
}

function identifierFromCanonical(canonical) {
  const name = canonical.split('/').pop().replace(/[^a-zA-Z0-9_-]/g, '_') || 'repo';
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return `${name}-${hash}`;
}

function workingDirectoryId(directory) {
  const root = resolve(directory);
  const name = basename(root).replace(/[^a-zA-Z0-9_-]/g, '_') || 'repository';
  return `${name}-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`;
}

function viewRepo(target) {
  try {
    const stdout = execFileSync('gh', ['repo', 'view', ...(target ? [target] : []), '--json', 'url'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const data = JSON.parse(stdout);
    return data && typeof data.url === 'string' ? canonicalGitRemote(data.url) : '';
  } catch {
    return '';
  }
}

function readRemotes(gitRoot) {
  const remotes = new Map();
  for (const line of gitText(['remote', '-v'], gitRoot).split('\n')) {
    const match = /^(.+?)\t(.+?)\s+\((fetch|push)\)$/.exec(line);
    if (!match) continue;
    const [, name, url, kind] = match;
    const entry = remotes.get(name) ?? { name, fetchUrl: '', pushUrl: '', resolved: '' };
    if (kind === 'fetch' && !entry.fetchUrl) entry.fetchUrl = url;
    if (kind === 'push') entry.pushUrl = url;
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
  const defaultHost = ghDefaultHost();
  const rawGhRepo = (process.env.GH_REPO || '').trim();
  const rawParts = rawGhRepo.replace(/\/+$/g, '').split('/');
  if (rawGhRepo && defaultHost.source === 'default' && rawParts.length === 2 && !rawParts[0].includes(':')) {
    const viewed = viewRepo(rawGhRepo);
    if (viewed) return { id: identifierFromCanonical(viewed), repo: viewed };
  }
  const ghRepo = canonicalRepositorySelector(rawGhRepo, defaultHost.host);
  if (ghRepo) return { id: identifierFromCanonical(ghRepo), repo: ghRepo };
  if (rawGhRepo) throw new Error(`invalid GH_REPO: ${rawGhRepo}`);
  const workTreeRoot = gitText(['rev-parse', '--show-toplevel'], cwd);
  const gitRoot = workTreeRoot || gitText(['rev-parse', '--absolute-git-dir'], cwd);
  if (!gitRoot) {
    const viewed = viewRepo(null);
    if (viewed) return { id: identifierFromCanonical(viewed), repo: viewed };
    return { id: workingDirectoryId(cwd), repo: '' };
  }
  const knownHosts = new Set(['github.com']);
  for (const host of configuredGhHosts()) {
    const normalized = normalizeGhHost(host);
    if (normalized) knownHosts.add(normalized);
  }
  if ((process.env.GH_HOST || '').trim()) knownHosts.add(defaultHost.host);
  let remotes = readRemotes(gitRoot)
    .map((remote) => ({
      ...remote,
      canonical: canonicalGitRemote(remote.fetchUrl) || canonicalGitRemote(remote.pushUrl),
    }))
    .filter((remote) => remote.canonical)
    .filter((remote) => knownHosts.has(remote.canonical.split('/')[0]));
  if (defaultHost.source !== 'default') {
    const onDefaultHost = remotes.filter((remote) => remote.canonical.startsWith(`${defaultHost.host}/`));
    if (defaultHost.source === 'env' || onDefaultHost.length > 0) remotes = onDefaultHost;
  }
  remotes.sort((left, right) => remoteSortScore(right.name) - remoteSortScore(left.name));
  const selected = remotes.find((remote) => remote.resolved);
  if (selected) {
    if (selected.resolved === 'base') {
      return { id: identifierFromCanonical(selected.canonical), repo: selected.canonical };
    }
    const resolved = canonicalRepositorySelector(selected.resolved, selected.canonical.split('/')[0]);
    if (resolved) return { id: identifierFromCanonical(resolved), repo: resolved };
    return { id: identifierFromCanonical(selected.canonical), repo: selected.canonical };
  }
  if (remotes.length > 0) {
    return { id: identifierFromCanonical(remotes[0].canonical), repo: remotes[0].canonical };
  }
  const viewedDefault = viewRepo(null);
  if (viewedDefault) return { id: identifierFromCanonical(viewedDefault), repo: viewedDefault };
  const commonDir = workTreeRoot
    ? gitText(['rev-parse', '--path-format=absolute', '--git-common-dir'], gitRoot)
    : '';
  const primaryRoot = workTreeRoot
    && basename(commonDir) === '.git'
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

// Replace the row of an existing date so a rerun leaves one sample per date; append otherwise.
function writeRow(out, row) {
  const lines = existsSync(out) && statSync(out).size > 0 ? readFileSync(out, 'utf8').trimEnd().split('\n') : [HEADER];
  const date = row.split(',', 1)[0];
  const index = lines.findIndex((line) => line.split(',', 1)[0] === date);
  if (index === -1) lines.push(row);
  else lines[index] = row;
  atomicWriteFileSync(out, `${lines.join('\n')}\n`);
}

async function main(argv) {
  try {
    const options = parseArgs(argv);
    const repository = effectiveGhRepository(process.cwd());
    const out = options.out
      ?? join(await resolveOmcStateRoot(process.cwd()), 'repo-health', repository.id, 'metrics-timeseries.csv');
    const row = buildRow(options.date, repository.repo);
    mkdirSync(dirname(out), { recursive: true });
    let outcome = 'unavailable';
    withStateFileLockSync(out, () => {
      writeRow(out, row);
      outcome = 'written';
      return outcome;
    }, false, LOCK_ATTEMPTS);
    if (outcome === 'written') {
      process.stdout.write(`${out}\n`);
      return 0;
    }
    throw new Error(`could not lock ${out}`);
  } catch (error) {
    process.stderr.write(`collect-metrics: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
