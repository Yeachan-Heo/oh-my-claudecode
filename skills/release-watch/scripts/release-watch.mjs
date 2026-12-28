#!/usr/bin/env node
/**
 * Release watch: observes one published release for a window (24 hours by default) and reports every surface with
 * its evidence. The state file keeps the schedule between runs, so the window survives a closed session: a sweep that
 * finds its next check overdue reports the window as open, never as clean.
 *
 * The cadence follows the observation schedule of claude-mem's childhood skill (plugin/skills/childhood/SKILL.md,
 * Apache-2.0): 45 s while a surface is unsettled, 180 s in a steady first hour, 1800 s in hours 1 to 6 and 7200 s in
 * hours 6 to 24.
 *
 *   release-watch.mjs start --repo OWNER/REPO --tag TAG [--package NAME] [--window-hours 24]
 *   release-watch.mjs sweep [--repo OWNER/REPO] [--probe-json ARGV]... TAG [--acknowledge-gaps]
 *   release-watch.mjs triage [--repo OWNER/REPO] TAG ISSUE...
 *
 * Exit codes: 0 when the sweep printed and no surface failed, 1 when a surface failed or the state cannot be used,
 * 2 for a usage error. gh and custom probes run without a shell. npm runs through a shell only on Windows, and
 * its arguments are validated before they reach it.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';
import { withStateFileLockSync } from '../../../scripts/lib/state-lock.mjs';

hardenWindowsExeSearch();

const execFileAsync = promisify(execFile);

const SCHEMA_VERSION = 1;
const HOUR_S = 3600;
const DEFAULT_WINDOW_HOURS = 24;
const UNSETTLED_DELAY_S = 45;
const STEADY_FIRST_HOUR_DELAY_S = 180;
const HOURS_1_TO_6_DELAY_S = 1800;
const HOURS_6_TO_24_DELAY_S = 7200;
const COMMAND_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 16 * 1024 * 1024;
const HISTORY_LIMIT = 200;
const OK_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);
const VALUE_OPTIONS = new Set(['--repo', '--tag', '--package', '--probe-json', '--window-hours']);
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const NPM_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PACKAGE_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const ISSUE_PATTERN = /^[1-9]\d*$/;
const USAGE =
  'usage: release-watch.mjs start --repo OWNER/REPO --tag TAG [--package NAME] [--window-hours 1-24]' +
  ' | sweep [--repo OWNER/REPO] [--probe-json ARGV]... TAG [--acknowledge-gaps] | triage [--repo OWNER/REPO] TAG ISSUE...';

/**
 * Seconds until the next check. A surface that is pending, failing or new keeps the 45 s cadence at any age; a steady
 * release is checked less often as it ages. Pure: the caller supplies the elapsed time and the settled state.
 */
export function nextDelay(elapsedSeconds, state = {}) {
  if (state.unsettled) return UNSETTLED_DELAY_S;
  if (elapsedSeconds < HOUR_S) return STEADY_FIRST_HOUR_DELAY_S;
  if (elapsedSeconds < 6 * HOUR_S) return HOURS_1_TO_6_DELAY_S;
  return HOURS_6_TO_24_DELAY_S;
}

class UsageError extends Error {}

function usage(message) {
  return new UsageError(message);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function parseOptions(args) {
  const values = new Map();
  const probes = [];
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    if (!VALUE_OPTIONS.has(arg)) throw usage(`unknown option ${arg}`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) throw usage(`option ${arg} requires a value`);
    i += 1;
    if (arg === '--probe-json') {
      probes.push(value);
    } else if (values.has(arg)) {
      throw usage(`option ${arg} is given more than once`);
    } else {
      values.set(arg, value);
    }
  }
  return { values, probes, positional };
}

function parseProbe(text) {
  let argv;
  try {
    argv = JSON.parse(text);
  } catch {
    throw usage('--probe-json must be a JSON array of strings');
  }
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((item) => typeof item === 'string' && item.length > 0)) {
    throw usage('--probe-json must be a non-empty JSON array of strings');
  }
  return argv;
}

function parseRepo(value) {
  if (value === undefined || !REPO_PATTERN.test(value)) throw usage('--repo must be OWNER/REPO');
  const [owner, name] = value.split('/');
  if (owner === '.' || owner === '..' || name === '.' || name === '..') throw usage('--repo must be OWNER/REPO');
  return value.toLowerCase();
}

function parseStart(args) {
  const { values, probes, positional } = parseOptions(args);
  if (probes.length > 0) throw usage('start takes no --probe-json; sweep takes it');
  if (positional.length > 0) throw usage(`unexpected argument ${positional[0]}`);
  const repo = parseRepo(values.get('--repo'));
  const tag = values.get('--tag');
  if (tag === undefined || !TAG_PATTERN.test(tag)) throw usage('--tag must be a release tag such as v1.2.3');
  const packageName = values.get('--package') ?? null;
  const version = SEMVER_PATTERN.test(tag.replace(/^v/, '')) ? tag.replace(/^v/, '') : null;
  if (packageName !== null) {
    if (!PACKAGE_PATTERN.test(packageName)) throw usage('--package must be an npm package name');
    if (version === null) throw usage('--package needs a tag that is a semver version, such as v1.2.3');
  }
  const windowText = values.get('--window-hours');
  const windowHours = windowText === undefined ? DEFAULT_WINDOW_HOURS : Number(windowText);
  if (!Number.isInteger(windowHours) || windowHours < 1 || windowHours > 24) {
    throw usage('--window-hours must be an integer from 1 to 24');
  }
  return { repo, tag, version, packageName, windowHours };
}

async function statePath(repo, tag) {
  const [owner, name] = repo.split('/');
  return join(await resolveOmcStateRoot(process.cwd()), 'release-watch', owner, name, `${tag}.json`);
}

async function findStatePaths(tag) {
  const base = join(await resolveOmcStateRoot(process.cwd()), 'release-watch');
  if (!existsSync(base)) return [];
  const found = [];
  for (const owner of readdirSync(base, { withFileTypes: true })) {
    if (!owner.isDirectory()) continue;
    for (const name of readdirSync(join(base, owner.name), { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const candidate = join(base, owner.name, name.name, `${tag}.json`);
      if (existsSync(candidate)) found.push(candidate);
    }
  }
  return found.sort();
}

async function resolveStatePath(repo, tag) {
  if (repo !== null) return statePath(repo, tag);
  const matches = await findStatePaths(tag);
  if (matches.length === 0) throw new Error(`no release watch for ${tag} here; run start first`);
  if (matches.length > 1) {
    throw new Error(`multiple release watches exist for ${tag}; pass --repo OWNER/REPO to select one`);
  }
  return matches[0];
}

const LOCK_RETRY_MS = 25;
const LOCK_ORPHAN_MS = 30_000;
const LOCK_WAIT_MAX_MS = 30 * 60_000;

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function readLockOwner(lockDir) {
  try {
    const owner = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8'));
    return owner !== null && typeof owner === 'object' ? owner : null;
  } catch {
    return null;
  }
}

function writeLockOwner(lockDir, token) {
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }));
}

function removeOwnedLockDir(lockDir, token) {
  const owner = readLockOwner(lockDir);
  if (owner?.token !== token) return false;
  try {
    rmSync(lockDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function isStaleLockDir(lockDir) {
  const owner = readLockOwner(lockDir);
  if (owner === null) {
    try {
      return Date.now() - statSync(lockDir).mtimeMs > LOCK_ORPHAN_MS;
    } catch {
      return false;
    }
  }
  return Number.isSafeInteger(owner.pid) && owner.pid > 0 && !pidIsAlive(owner.pid);
}

/** Serializes stale-lock reclamation using OMC's cross-process state lock so competing reclaimers cannot race. */
function reclaimStaleWatchLock(lockDir) {
  const result = withStateFileLockSync(`${lockDir}.reclaim`, () => {
    // Clean any legacy reclaim directory left by older runs; no active reclaimer can exist outside this lock.
    try {
      rmSync(`${lockDir}.reclaim`, { recursive: true, force: true });
    } catch {}
    if (!isStaleLockDir(lockDir)) return;
    const owner = readLockOwner(lockDir);
    if (owner?.token) removeOwnedLockDir(lockDir, owner.token);
    else {
      try {
        rmSync(lockDir, { recursive: true, force: true });
      } catch {}
    }
  });
  if (!result.acquired) {
    throw new Error(`timed out waiting for release-watch reclaim lock: ${lockDir}`);
  }
}

/** Serializes read-modify-write state changes for one watch across concurrent sweep and triage processes. */
async function withWatchLock(filePath, callback) {
  const lockDir = `${filePath}.lock`;
  mkdirSync(dirname(lockDir), { recursive: true });
  const waitStarted = Date.now();
  while (true) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (isStaleLockDir(lockDir)) {
        reclaimStaleWatchLock(lockDir);
        continue;
      }
      if (Date.now() - waitStarted > LOCK_WAIT_MAX_MS) {
        throw new Error(`timed out waiting for release-watch lock: ${lockDir}`);
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, LOCK_RETRY_MS));
    }
  }
  const token = randomUUID();
  try {
    writeLockOwner(lockDir, token);
    return await callback();
  } finally {
    removeOwnedLockDir(lockDir, token);
  }
}

async function writeStateAt(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temporary, path);
}

async function readStateAt(path, tag) {
  if (!existsSync(path)) throw new Error(`no release watch for ${tag} here; run start first`);
  let state;
  try {
    state = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  if (state === null || typeof state !== 'object' || state.schema_version !== SCHEMA_VERSION) {
    throw new Error(`${path} has an unknown schema version`);
  }
  // The state file is not trusted: its values reach gh, npm (through a shell on Windows) and file paths.
  if (
    !REPO_PATTERN.test(state.repo) ||
    !TAG_PATTERN.test(state.tag) ||
    (state.version !== null && !SEMVER_PATTERN.test(state.version)) ||
    (state.package !== null && !NPM_NAME_PATTERN.test(state.package))
  ) {
    throw new Error(`${path} has values that are not valid for a release watch`);
  }
  return state;
}

async function start(options) {
  const path = await statePath(options.repo, options.tag);
  return withWatchLock(path, async () => {
    if (existsSync(path)) {
      throw new Error(`release watch for ${options.tag} on ${options.repo} already exists; sweep it instead of starting again`);
    }
    const commit = await resolveTagCommit(options.repo, options.tag);
    const now = Date.now();
    const nextCheckAt = iso(now + UNSETTLED_DELAY_S * 1000);
    const state = {
      schema_version: SCHEMA_VERSION,
      repo: options.repo,
      tag: options.tag,
      version: options.version,
      commit,
      package: options.packageName,
      window_hours: options.windowHours,
      started_at: iso(now),
      next_check_at: nextCheckAt,
      last_delay_seconds: UNSETTLED_DELAY_S,
      missed_checks: 0,
      unsettled: false,
      done: false,
      history: [],
      triaged_issues: [],
    };
    await writeStateAt(path, state);
    return {
      tag: options.tag,
      repo: options.repo,
      commit,
      started_at: state.started_at,
      window_open_until: iso(now + options.windowHours * HOUR_S * 1000),
      next_check_at: nextCheckAt,
    };
  });
}

function parseSweep(args) {
  const acknowledgeGaps = args.includes('--acknowledge-gaps');
  const { values, probes, positional } = parseOptions(args.filter((arg) => arg !== '--acknowledge-gaps'));
  for (const option of values.keys()) {
    if (option !== '--repo') throw usage(`unknown option ${option}`);
  }
  if (positional.length !== 1) {
    throw usage('sweep takes exactly one TAG and optionally --repo OWNER/REPO, --probe-json ARGV and --acknowledge-gaps');
  }
  if (!TAG_PATTERN.test(positional[0])) throw usage('TAG must be a release tag such as v1.2.3');
  const repo = values.has('--repo') ? parseRepo(values.get('--repo')) : null;
  return { repo, tag: positional[0], acknowledgeGaps, probes: probes.map(parseProbe) };
}

function parseTriage(args) {
  const { values, probes, positional } = parseOptions(args);
  for (const option of values.keys()) {
    if (option !== '--repo') throw usage(`unknown option ${option}`);
  }
  if (positional.length < 2 || probes.length > 0) {
    throw usage('triage takes [--repo OWNER/REPO] TAG and one or more ISSUE numbers');
  }
  const [tag, ...numbers] = positional;
  if (!TAG_PATTERN.test(tag)) throw usage('TAG must be a release tag such as v1.2.3');
  if (!numbers.every((item) => ISSUE_PATTERN.test(item))) throw usage('ISSUE must be a positive issue number');
  const repo = values.has('--repo') ? parseRepo(values.get('--repo')) : null;
  return { repo, tag, issues: [...new Set(numbers.map(Number))] };
}

const surface = (name, status, evidence) => ({ name, status, evidence });

function reason(error) {
  if (error?.code === 'ENOENT') return 'command not found';
  const text = String(error?.stderr || error?.message || error || '');
  const line = text
    .split('\n')
    .map((item) => item.trim())
    .find(Boolean);
  return (line ?? 'no output').slice(0, 200);
}

async function run(file, args, options = {}) {
  const { stdout } = await execFileAsync(file, args, {
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    ...options,
  });
  return stdout;
}

/**
 * The commit a tag points to on the GitHub remote, read through the API: the local clone is not consulted, so a tag
 * moved on the remote is seen from any checkout. An annotated tag is peeled to its commit. start pins the result, so a
 * tag that does not resolve is refused rather than pinned to nothing.
 */
const MAX_TAG_CHAIN_DEPTH = 10;

async function resolveTagCommit(repo, tag) {
  try {
    const ref = JSON.parse(await run('gh', ['api', `repos/${repo}/git/ref/tags/${tag}`]));
    let object = ref.object;
    for (let depth = 0; object?.type === 'tag'; depth += 1) {
      if (depth >= MAX_TAG_CHAIN_DEPTH) {
        throw new Error(`it exceeds ${MAX_TAG_CHAIN_DEPTH} annotated tag layers`);
      }
      object = JSON.parse(await run('gh', ['api', `repos/${repo}/git/tags/${object.sha}`])).object;
    }
    if (object?.type === 'commit' && /^[0-9a-f]{40}$/.test(object.sha)) return object.sha;
    throw new Error(`it points to a ${object?.type}, not a commit`);
  } catch (error) {
    throw new Error(`tag ${tag} does not resolve to a commit on ${repo}: ${reason(error)}`);
  }
}

/**
 * Source and CI: the tag on the remote must still point to the commit that start pinned, and every CI run of that commit
 * must have succeeded. A moved tag fails; a late CI failure counts.
 */
async function probeSourceAndCi(state) {
  const name = 'source-ci';
  let sha;
  try {
    sha = await resolveTagCommit(state.repo, state.tag);
  } catch (error) {
    return surface(name, 'unavailable', reason(error));
  }
  if (sha !== state.commit) return surface(name, 'fail', `tag ${state.tag} moved from ${state.commit} to ${sha}`);
  const short = sha.slice(0, 12);
  let pages;
  try {
    // The REST runs endpoint covers every workflow (including disabled ones); --paginate --slurp follows every page,
    // so a failure past the first 100 runs is still discovered.
    pages = JSON.parse(
      await run('gh', [
        'api',
        '--paginate',
        '--slurp',
        `repos/${state.repo}/actions/runs?head_sha=${sha}&per_page=100`,
      ]),
    );
  } catch (error) {
    return surface(name, 'unavailable', `gh api actions/runs failed: ${reason(error)}`);
  }
  if (!Array.isArray(pages) || pages.some((page) => page === null || typeof page !== 'object' || !Array.isArray(page.workflow_runs))) {
    return surface(name, 'unavailable', 'gh api actions/runs returned no run pages');
  }
  const runs = pages.flatMap((page) => page.workflow_runs);
  const failed = runs.filter((item) => item.status === 'completed' && !OK_CONCLUSIONS.has(item.conclusion));
  if (failed.length > 0) {
    const names = failed.map((item) => `${item.name} (${item.conclusion})`).join(', ');
    return surface(name, 'fail', `${failed.length} CI run(s) failed for ${short}: ${names}`);
  }
  if (runs.length === 0) return surface(name, 'pending', `no CI runs for ${short} yet`);
  const running = runs.filter((item) => item.status !== 'completed');
  if (running.length > 0) return surface(name, 'pending', `${running.length} CI run(s) still running for ${short}`);
  return surface(name, 'ok', `${runs.length} CI run(s) succeeded for ${short}`);
}

function npmFailure(name, what, error) {
  if (/\bE404\b/.test(`${error?.stderr ?? ''}${error?.message ?? ''}`)) {
    return surface(name, 'pending', `${what} (E404: not in the registry yet)`);
  }
  return surface(name, 'unavailable', `${what}: ${reason(error)}`);
}

/** npm: the exact version must be visible and the latest dist-tag must point to it. */
export async function probeNpm(state, { platform = process.platform, execute = run } = {}) {
  const name = 'npm';
  const spec = `${state.package}@${state.version}`;
  const shell = platform === 'win32';
  let view;
  try {
    view = JSON.parse(await execute('npm', ['view', spec, 'version', 'dist.integrity', '--json'], { shell }));
  } catch (error) {
    return npmFailure(name, `${spec} is not visible`, error);
  }
  if (view === null || typeof view !== 'object') {
    return surface(name, 'unavailable', `npm view ${spec} returned no version object`);
  }
  if (view.version !== state.version) {
    return surface(name, 'pending', `npm reports ${view.version ?? 'no version'} for ${spec}`);
  }
  let tags;
  try {
    tags = JSON.parse(await execute('npm', ['view', state.package, 'dist-tags', '--json'], { shell }));
  } catch (error) {
    return npmFailure(name, `dist-tags of ${state.package} are not visible`, error);
  }
  if (tags === null || typeof tags !== 'object') {
    return surface(name, 'unavailable', 'npm view dist-tags returned no object');
  }
  if (tags.latest !== state.version) {
    return surface(name, 'pending', `latest dist-tag is ${tags.latest ?? 'missing'}, not ${state.version}`);
  }
  return surface(name, 'ok', `${spec} is published and the latest dist-tag points to it`);
}

/**
 * Issues opened since the start. Each one stays pending until `triage` records it; a triaged issue does not hold the
 * surface open.
 */
async function probeNewIssues(state) {
  const name = 'new-issues';
  const since = state.started_at;
  const sinceMs = Date.parse(since);
  const params = new URLSearchParams({ state: 'all', since, per_page: '100' });
  let pages;
  try {
    pages = JSON.parse(
      await run('gh', [
        'api',
        '--paginate',
        '--slurp',
        `repos/${state.repo}/issues?${params.toString()}`,
      ]),
    );
  } catch (error) {
    return surface(name, 'unavailable', `gh api issues failed: ${reason(error)}`);
  }
  if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) {
    return surface(name, 'unavailable', 'gh api issues returned no issue pages');
  }
  const issues = pages
    .flatMap((page) => page)
    .filter((item) => item && !item.pull_request && typeof item.created_at === 'string' && Date.parse(item.created_at) >= sinceMs);
  if (issues.length === 0) return surface(name, 'ok', `no issue opened since ${since}`);
  const numbers = issues.map((item) => `#${item.number}`).join(', ');
  const untriaged = issues.filter((item) => !state.triaged_issues.includes(item.number));
  if (untriaged.length === 0) return surface(name, 'ok', `${issues.length} issue(s) opened since the start, all triaged: ${numbers}`);
  const pending = untriaged.map((item) => `#${item.number}`).join(', ');
  return surface(name, 'pending', `${untriaged.length} untriaged issue(s) opened since the start: ${pending}`);
}

/** A custom probe: argv runs without a shell in a fresh temporary directory; its exit code is the evidence. */
async function probeCommand(argv, name) {
  const dir = mkdtempSync(join(tmpdir(), 'release-watch-probe-'));
  try {
    await execFileAsync(argv[0], argv.slice(1), {
      cwd: dir,
      timeout: PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
    });
    return surface(name, 'ok', 'exit:0');
  } catch (error) {
    if (typeof error.code === 'number') return surface(name, 'fail', `exit:${error.code}`);
    if (error.killed) return surface(name, 'unavailable', 'timed out or output limit reached');
    if (error.signal) return surface(name, 'fail', `signal:${error.signal}`);
    return surface(name, 'unavailable', `cannot start: ${reason(error)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function probeSurfaces(state, probes) {
  const surfaces = [await probeSourceAndCi(state)];
  if (state.package !== null) surfaces.push(await probeNpm(state));
  surfaces.push(await probeNewIssues(state));
  for (const [index, argv] of probes.entries()) {
    surfaces.push(await probeCommand(argv, `probe-${index + 1}`));
  }
  return surfaces;
}

/**
 * Checks that were due before this sweep and not run. A check more than one interval overdue counts as missed, and a
 * window with a missed check is reported open, not clean.
 */
function countMissed(state, nowMs) {
  if (state.next_check_at === null) return 0;
  const lateSeconds = (nowMs - Date.parse(state.next_check_at)) / 1000;
  return lateSeconds > state.last_delay_seconds ? Math.floor(lateSeconds / state.last_delay_seconds) : 0;
}

/**
 * --acknowledge-gaps is the explicit way out of a window that missed checks: the gaps are recorded in the history and
 * the count is cleared, so a finished window can be done. Without it the count is kept and the window stays open.
 */
async function sweep({ repo, tag, acknowledgeGaps, probes }) {
  const path = await resolveStatePath(repo, tag);
  return withWatchLock(path, async () => {
    const state = await readStateAt(path, tag);
    const startedMs = Date.parse(state.started_at);
    const windowEndMs = startedMs + state.window_hours * HOUR_S * 1000;
    const sweepStartedMs = Date.now();
    const gaps = state.missed_checks + countMissed(state, sweepStartedMs);
    const acknowledged = acknowledgeGaps ? gaps : 0;
    const missedChecks = acknowledgeGaps ? 0 : gaps;
    const surfaces = await probeSurfaces(state, probes);
    const completedMs = Date.now();
    const unsettled = surfaces.some((item) => item.status === 'fail' || item.status === 'pending');
    const clean = surfaces.every((item) => item.status === 'ok');
    const done = completedMs >= windowEndMs && clean && missedChecks === 0;
    const delaySeconds = done ? 0 : nextDelay((completedMs - startedMs) / 1000, { unsettled });
    const nextCheckAt = done ? null : iso(completedMs + delaySeconds * 1000);
    const statuses = Object.fromEntries(surfaces.map((item) => [item.name, item.status]));
    await writeStateAt(path, {
      ...state,
      next_check_at: nextCheckAt,
      last_delay_seconds: done ? state.last_delay_seconds : delaySeconds,
      missed_checks: missedChecks,
      unsettled,
      done,
      history: [
        ...state.history,
        { at: iso(completedMs), statuses, ...(acknowledged > 0 ? { acknowledged_gaps: acknowledged } : {}) },
      ].slice(-HISTORY_LIMIT),
    });
    return {
      tag,
      repo: state.repo,
      swept_at: iso(completedMs),
      surfaces,
      coverage_gaps: surfaces.filter((item) => item.status === 'unavailable').map((item) => item.name),
      next_delay_seconds: delaySeconds,
      next_check_at: nextCheckAt,
      window_open_until: iso(windowEndMs),
      done,
      missed_checks: missedChecks,
    };
  });
}

/** Records issues as triaged, so they no longer hold the new-issues surface pending. */
async function triage({ repo, tag, issues }) {
  const path = await resolveStatePath(repo, tag);
  return withWatchLock(path, async () => {
    const state = await readStateAt(path, tag);
    const triaged = [...new Set([...state.triaged_issues, ...issues])].sort((a, b) => a - b);
    await writeStateAt(path, { ...state, triaged_issues: triaged });
    return { tag, triaged_issues: triaged };
  });
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main(argv) {
  const [command, ...args] = argv;
  try {
    if (command === 'start') {
      writeJson(await start(parseStart(args)));
      return 0;
    }
    if (command === 'triage') {
      writeJson(await triage(parseTriage(args)));
      return 0;
    }
    if (command === 'sweep') {
      const result = await sweep(parseSweep(args));
      writeJson(result);
      return result.surfaces.some((item) => item.status === 'fail') ? 1 : 0;
    }
    throw usage(command === undefined ? 'missing command' : `unknown command ${command}`);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`release-watch: ${error.message}\n${USAGE}\n`);
      return 2;
    }
    process.stderr.write(`release-watch: ${error.message}\n`);
    return 1;
  }
}

const isEntry = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntry) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
