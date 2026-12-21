// Repository change window: a local schedule of blocked periods for commits and pushes.
// The design follows loopx capabilities/repository_change_window/README.md (Apache-2.0): blocked periods per weekday
// set and IANA timezone, git hooks that run the hook they replace first, and a ledger of pending changes.
// This module is hook-safe: it has no top-level await and imports only Node built-ins and the atomic writer.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, appendFileSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from './atomic-write.mjs';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
// 1970-01-01 was a Thursday; weekday indexes are Monday-based (mon = 0).
const EPOCH_WEEKDAY_OFFSET = 3;
const MAX_NEXT_ELIGIBLE_DAYS = 370;

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const MODES = ['hooks', 'strict'];

export class ChangeWindowError extends Error {}

const SPEC = /^(\S+)\s+(\d{2}:\d{2})-(\d{2}:\d{2})$/;
const RANGE = /^([a-z]{3})-([a-z]{3})$/;

function weekdayIndex(name) {
  const index = WEEKDAYS.indexOf(name);
  if (index === -1) throw new ChangeWindowError(`unknown weekday "${name}"; use mon, tue, wed, thu, fri, sat or sun`);
  return index;
}

// "HH:MM" in 00:00..24:00 as minutes since midnight. 24:00 is the end of the day and takes no minutes.
function clockMinutes(text) {
  const match = /^(\d{2}):(\d{2})$/.exec(text);
  if (!match) throw new ChangeWindowError(`time "${text}" must be HH:MM`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 24 || minutes > 59 || (hours === 24 && minutes !== 0)) {
    throw new ChangeWindowError(`time "${text}" is outside 00:00..24:00`);
  }
  return hours * 60 + minutes;
}

// Weekday names from "mon-fri", "sat,sun", "*" or "fri-mon" (a range that wraps the week), as indexes in weekday order.
function parseDays(text) {
  const picked = new Set();
  for (const token of text.toLowerCase().split(',')) {
    if (token === '*') {
      WEEKDAYS.forEach((_, index) => picked.add(index));
      continue;
    }
    const range = RANGE.exec(token);
    if (range) {
      const first = weekdayIndex(range[1]);
      const last = weekdayIndex(range[2]);
      for (let day = first; ; day = (day + 1) % 7) {
        picked.add(day);
        if (day === last) break;
      }
      continue;
    }
    picked.add(weekdayIndex(token));
  }
  return [...picked].sort((a, b) => a - b);
}

/** Parses one window such as "mon-fri 10:00-21:00" into { days, from, to } with weekday names and HH:MM times. */
export function parseWindowSpec(spec) {
  const match = SPEC.exec(String(spec).trim());
  if (!match) throw new ChangeWindowError(`window "${spec}" must look like "mon-fri 10:00-21:00"`);
  const from = clockMinutes(match[2]);
  const to = clockMinutes(match[3]);
  if (from === to) throw new ChangeWindowError(`window "${spec}" has the same start and end`);
  return {
    days: parseDays(match[1]).map((index) => WEEKDAYS[index]),
    from: match[2],
    to: match[3],
  };
}

function validZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new ChangeWindowError(`timezone "${tz}" is not an IANA zone`);
  }
}

/** Validates a config { tz, windows: [{ days, from, to }], mode } and returns it in normalized form. */
export function normalizeConfig(input) {
  if (typeof input !== 'object' || input === null) throw new ChangeWindowError('the change window config must be an object');
  const { tz, windows, mode = 'hooks' } = input;
  if (typeof tz !== 'string' || tz === '') throw new ChangeWindowError('the change window needs a timezone');
  validZone(tz);
  if (!MODES.includes(mode)) throw new ChangeWindowError(`mode must be one of ${MODES.join(', ')}`);
  if (!Array.isArray(windows) || windows.length === 0) throw new ChangeWindowError('the change window needs at least one window');
  return {
    tz,
    windows: windows.map((window) => {
      if (!Array.isArray(window?.days) || window.days.length === 0) throw new ChangeWindowError('a window needs days');
      const days = parseDays(window.days.join(','));
      const from = clockMinutes(window.from);
      const to = clockMinutes(window.to);
      if (from === to) throw new ChangeWindowError('a window has the same start and end');
      return { days: days.map((index) => WEEKDAYS[index]), from: window.from, to: window.to };
    }),
    mode,
  };
}

// The wall clock of an instant in a zone, as the milliseconds that the same wall clock reads in UTC.
const formatters = new Map();
function wallClock(ms, tz) {
  let formatter = formatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(tz, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
}

// The instant at which a zone's wall clock reads `wall`. Two steps settle a daylight-saving transition.
function instantOfWall(wall, tz) {
  const first = wall - (wallClock(wall, tz) - wall);
  return wall - (wallClock(first, tz) - first);
}

/** The instant the blocked period containing `ms` ends, or null when `ms` is outside every window. */
export function blockedUntil(ms, config) {
  const wall = wallClock(ms, config.tz);
  const today = Math.floor(wall / DAY_MS) * DAY_MS;
  let end = null;
  for (const window of config.windows) {
    const from = clockMinutes(window.from) * MINUTE_MS;
    const to = clockMinutes(window.to) * MINUTE_MS;
    const overnight = from > to;
    // A window is counted from the day it starts on: today's, or yesterday's when it runs past midnight.
    for (const shift of [0, -1]) {
      const startDay = today + shift * DAY_MS;
      const weekday = WEEKDAYS[(((Math.floor(startDay / DAY_MS) + EPOCH_WEEKDAY_OFFSET) % 7) + 7) % 7];
      if (!window.days.includes(weekday)) continue;
      const start = instantOfWall(startDay + from, config.tz);
      const finish = instantOfWall(startDay + to + (overnight ? DAY_MS : 0), config.tz);
      if (start <= ms && ms < finish && (end === null || finish > end)) end = finish;
    }
  }
  return end;
}

export function isBlocked(ms, config) {
  return blockedUntil(ms, config) !== null;
}

/** The first instant at or after `ms` outside every window, or null when none exists within MAX_NEXT_ELIGIBLE_DAYS. */
export function nextEligibleAt(ms, config) {
  let instant = ms;
  while (instant - ms <= MAX_NEXT_ELIGIBLE_DAYS * DAY_MS) {
    const end = blockedUntil(instant, config);
    if (end === null) return instant;
    instant = end;
  }
  return null;
}

/** An instant as UTC without milliseconds: 2026-12-16T13:00:00Z. */
export function formatInstant(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Current time for the window in `root`. A clock file (<root>/.omc/change-window/clock) replaces the clock only under
 * NODE_ENV=test; the integration tests write it per repository. No environment variable is read: git hooks inherit the
 * environment of the git command, so a variable would reach them and turn the window off.
 */
export function changeWindowNow(root) {
  const path = join(root, STATE_DIR, CLOCK_NAME);
  if (process.env.NODE_ENV === 'test' && existsSync(path)) {
    const fixed = readFileSync(path, 'utf8').trim();
    const ms = Date.parse(fixed);
    if (Number.isNaN(ms)) throw new ChangeWindowError(`the test clock "${fixed}" is not a date`);
    return ms;
  }
  return Date.now();
}

// Client hooks of githooks(5). fsmonitor-watchman is not a hook of this kind: git runs it from core.fsmonitor.
export const CLIENT_HOOKS = [
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg',
  'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-auto-gc', 'post-rewrite',
  'sendemail-validate', 'reference-transaction', 'post-index-change',
];

export const CONFIG_PATH = join('.omc', 'change-window.json');
const STATE_DIR = join('.omc', 'change-window');
const CLOCK_NAME = 'clock';
const LOCATOR_NAME = 'locator.json';
const HOOKS_NAME = 'hooks';
const ENTRY_NAME = 'change-window-hook.mjs';
const WRAPPER_NAME = 'wrapper.sh';
const SSH_NAME = 'ssh';
const SSH_TEMPLATE_NAME = 'ssh.sh';
const LEDGER_NAME = 'ledger.jsonl';
const GIT_TIMEOUT_MS = 10_000;
const ZERO_OID = /^0+$/;
const OBJECT_ID = /^[0-9a-f]{40,64}$/;

/** The package root that holds scripts/: found from this module in the source tree, dist/ and the CJS bundle alike. */
function packageRoot() {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, '..'), join(here, '..', '..'), join(here, '..', '..', '..')];
  return candidates.find((candidate) => existsSync(join(candidate, 'package.json'))) ?? candidates[1];
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS });
}

function gitOptional(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

/** The top of the working tree that holds `cwd`. */
export function repoRoot(cwd) {
  const top = gitOptional(cwd, ['rev-parse', '--show-toplevel']);
  if (top === null) throw new ChangeWindowError('not inside a git repository');
  return top.replace(/\n$/, '');
}

// A repository-local value, or null when the key is not set there.
function localConfig(root, key) {
  const value = gitOptional(root, ['config', '--local', '--get', key]);
  return value === null ? null : value.replace(/\n$/, '');
}

function restoreLocalConfig(root, key, value) {
  if (value === null) {
    spawnSync('git', ['config', '--local', '--unset', key], { cwd: root, stdio: 'ignore' });
  } else {
    git(root, ['config', '--local', key, value]);
  }
}

// The hooks directory git uses without the window: the configured one, or the default of the repository.
function effectiveHooksDir(root) {
  return resolve(root, git(root, ['rev-parse', '--git-path', HOOKS_NAME]).replace(/\n$/, ''));
}

function stateDirOf(root) {
  return join(root, STATE_DIR);
}

function hooksDirOf(root) {
  return join(stateDirOf(root), HOOKS_NAME);
}

function locatorOf(root) {
  return join(stateDirOf(root), LOCATOR_NAME);
}

function sshWrapperOf(root) {
  return join(stateDirOf(root), SSH_NAME);
}

function configOf(root) {
  return join(root, CONFIG_PATH);
}

function ledgerOf(root) {
  return join(stateDirOf(root), LEDGER_NAME);
}

/** The pending-change ledger of `root`: one JSON object per line, oldest first. */
export function readLedger(root) {
  const path = ledgerOf(root);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

function readLocator(root) {
  const path = locatorOf(root);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

/** The config of the window in `root`, normalized, or null when none is written. */
export function readConfig(root) {
  const path = configOf(root);
  return existsSync(path) ? normalizeConfig(JSON.parse(readFileSync(path, 'utf8'))) : null;
}

function scriptPath(...parts) {
  return join(packageRoot(), 'scripts', ...parts);
}

function writeWrapper(path, template, values) {
  let body = template;
  for (const [key, value] of Object.entries(values)) body = body.replaceAll(`@${key}@`, shellQuote(value));
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/**
 * Installs the window in `root`: writes the config, one wrapper per client hook, and points core.hooksPath at the wrappers.
 * The previous core.hooksPath value and the previous hooks directory are kept in the locator; a reinstall keeps them.
 */
export function installChangeWindow(root, config) {
  const hooksDir = hooksDirOf(root);
  const locator = readLocator(root) ?? {
    version: 1,
    hooksPath: localConfig(root, 'core.hooksPath'),
    previousHooksDir: effectiveHooksDir(root),
    sshManaged: false,
    previousSshCommand: localConfig(root, 'core.sshCommand'),
  };
  if (resolve(locator.previousHooksDir) === resolve(hooksDir)) {
    throw new ChangeWindowError('the previous hooks directory is the change window directory; run uninstall first');
  }
  const template = readFileSync(scriptPath('change-window-hooks', WRAPPER_NAME), 'utf8');
  const entry = scriptPath(ENTRY_NAME);
  mkdirSync(hooksDir, { recursive: true });
  atomicWriteFileSync(configOf(root), `${JSON.stringify(config, null, 2)}\n`);
  if (config.mode === 'strict') {
    // The previous command runs after the refusal check; without a previous command git's default ssh runs.
    const previous = locator.previousSshCommand ?? 'ssh';
    writeWrapper(sshWrapperOf(root), readFileSync(scriptPath('change-window-hooks', SSH_TEMPLATE_NAME), 'utf8'), {
      NODE: process.execPath,
      ENTRY: entry,
      COMMAND: `${previous} "$@"`,
    });
    git(root, ['config', '--local', 'core.sshCommand', shellQuote(sshWrapperOf(root))]);
    locator.sshManaged = true;
  } else if (locator.sshManaged) {
    restoreLocalConfig(root, 'core.sshCommand', locator.previousSshCommand);
    rmSync(sshWrapperOf(root), { force: true });
    locator.sshManaged = false;
  }
  atomicWriteFileSync(locatorOf(root), `${JSON.stringify(locator, null, 2)}\n`);
  for (const name of CLIENT_HOOKS) {
    writeWrapper(join(hooksDir, name), template, {
      NODE: process.execPath,
      ENTRY: entry,
      HOOK: name,
      PREVIOUS: locator.previousHooksDir,
    });
  }
  git(root, ['config', '--local', 'core.hooksPath', hooksDir]);
  return { hooksDir };
}

/** Removes the window and restores the git values that were in place before the install. False when none is installed. */
export function uninstallChangeWindow(root) {
  const locator = readLocator(root);
  if (locator === null) return false;
  restoreLocalConfig(root, 'core.hooksPath', locator.hooksPath);
  if (locator.sshManaged) restoreLocalConfig(root, 'core.sshCommand', locator.previousSshCommand);
  rmSync(hooksDirOf(root), { recursive: true, force: true });
  rmSync(sshWrapperOf(root), { force: true });
  rmSync(locatorOf(root), { force: true });
  rmSync(configOf(root), { force: true });
  return true;
}

function wrapperIsIntact(path, entry) {
  try {
    accessSync(path, constants.X_OK);
  } catch {
    return false;
  }
  return readFileSync(path, 'utf8').includes(shellQuote(entry));
}

/** The problems of an installed window, one line each. An empty list means the window is intact. */
export function verifyChangeWindow(root) {
  if (readLocator(root) === null) return ['not installed: the locator is missing'];
  const problems = [];
  if ((statSync(locatorOf(root)).mode & 0o777) !== 0o600) problems.push('the locator is not mode 0600');
  try {
    if (readConfig(root) === null) problems.push('the config is missing');
  } catch (error) {
    problems.push(`the config is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  const hooksDir = hooksDirOf(root);
  if (localConfig(root, 'core.hooksPath') !== hooksDir) problems.push('core.hooksPath does not point at the change window hooks');
  const entry = scriptPath(ENTRY_NAME);
  for (const name of CLIENT_HOOKS) {
    if (!wrapperIsIntact(join(hooksDir, name), entry)) problems.push(`missing hook wrapper ${name}`);
  }
  if (readLocator(root).sshManaged) {
    if (localConfig(root, 'core.sshCommand') !== shellQuote(sshWrapperOf(root))) {
      problems.push('core.sshCommand does not point at the change window SSH wrapper');
    }
    if (!wrapperIsIntact(sshWrapperOf(root), entry)) problems.push('missing SSH wrapper');
  }
  return problems;
}

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Runs the hook that the window replaced, with the git arguments and standard input. Its exit code is returned. */
function runPreviousHook(name, previousDir, args, input) {
  const hook = join(previousDir, name);
  if (!isExecutable(hook)) return 0;
  const result = input === undefined
    ? spawnSync(hook, args, { stdio: 'inherit' })
    : spawnSync(hook, args, { input, stdio: ['pipe', 'inherit', 'inherit'] });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

/** The window in `root` at `now`: whether it is installed, its config, whether it blocks now, and the pending changes. */
export function windowStatus(root, now) {
  const installed = readLocator(root) !== null;
  const config = readConfig(root);
  const pending = readLedger(root).filter((entry) => entry.state === 'pending').length;
  const blocked = config !== null && isBlocked(now, config);
  return {
    installed,
    config,
    blocked,
    nextEligibleAt: blocked ? nextEligibleAt(now, config) : null,
    pending,
  };
}

/** Records the current checkout's commit as a pending change, the same entry a blocked commit would leave. */
export function recordCurrentChange(root, now) {
  return recordChange(root, 'commit', commitIdentity(root), now);
}

function writeLedger(root, entries) {
  mkdirSync(stateDirOf(root), { recursive: true });
  atomicWriteFileSync(ledgerOf(root), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
}

// The tree is reachable from the branch when one of its recent commits has it. The walk is bounded: a pending change lands
// on the tip, so its commit is among the newest; a larger walk overflows git's output buffer and the change stays pending.
const RECENT_TREES = 2000;

function branchHoldsTree(root, branch, tree) {
  const trees = gitOptional(root, ['log', `--max-count=${RECENT_TREES}`, '--format=%T', `refs/heads/${branch}`, '--']);
  return trees !== null && trees.split('\n').includes(tree);
}

// A push is landed when a remote-tracking ref holds the commit that was refused: the branch may hold the same tree already.
function pushLanded(root, entry) {
  if (!entry.head) return false;
  const holders = gitOptional(root, ['for-each-ref', '--contains', entry.head, '--format=%(refname)', 'refs/remotes']);
  return holders !== null && holders.trim() !== '';
}

function changeLanded(root, entry) {
  if (entry.kind === 'push') return pushLanded(root, entry);
  return Boolean(entry.branch && entry.indexTree) && branchHoldsTree(root, entry.branch, entry.indexTree);
}

/** Marks each pending change whose index tree a local branch holds as landed. Returns the counts. */
export function reconcileLedger(root, now) {
  let landed = 0;
  const entries = readLedger(root).map((entry) => {
    if (entry.state !== 'pending' || !changeLanded(root, entry)) return entry;
    landed += 1;
    return { ...entry, state: 'landed', resolvedAt: formatInstant(now) };
  });
  if (landed > 0) writeLedger(root, entries);
  return { landed, pending: entries.filter((entry) => entry.state === 'pending').length };
}

/** Closes one pending change as `landed` or `dropped`. Returns the entry, or throws when the id is not in the ledger. */
export function resolveChange(root, id, state, now) {
  const entries = readLedger(root);
  const index = entries.findIndex((entry) => entry.change_id === id);
  if (index === -1) throw new ChangeWindowError(`no change ${id} in the ledger`);
  entries[index] = { ...entries[index], state, resolvedAt: formatInstant(now) };
  writeLedger(root, entries);
  return entries[index];
}

/** The SSH route of strict mode: refuses a push (git-receive-pack) while the window blocks; a fetch always passes. */
export function runSshRoute({ args }) {
  if (!args.some((arg) => arg.includes('git-receive-pack'))) return 0;
  const root = repoRoot(process.cwd());
  const config = readConfig(root);
  if (config === null) return 0;
  const now = changeWindowNow(root);
  if (!isBlocked(now, config)) return 0;
  return refuse(root, 'push', pushIdentity(root, args.join(' ')), nextEligibleAt(now, config), now);
}

/**
 * The SessionStart line for the window. It is shown only with OMC_CHANGE_WINDOW=1, while the window blocks or changes are
 * pending. A failure here is not reported: the advisory is additive and never stops the session.
 */
export function changeWindowAdvisory(cwd, env = process.env) {
  if (env.OMC_CHANGE_WINDOW !== '1') return null;
  try {
    const root = repoRoot(cwd);
    const status = windowStatus(root, changeWindowNow(root));
    if (!status.installed || (!status.blocked && status.pending === 0)) return null;
    const blocked = status.blocked
      ? `blocked until ${status.nextEligibleAt === null ? 'no end date' : formatInstant(status.nextEligibleAt)}`
      : 'open now';
    return `[CHANGE WINDOW] Commits and pushes are ${blocked}. Pending changes: ${status.pending}. `
      + 'Run "omc change-window status" to see the schedule.';
  } catch {
    return null;
  }
}

// The hooks that check the window. reference-transaction checks only in strict mode.
const GUARDED_HOOKS = ['pre-commit', 'pre-push', 'reference-transaction'];

// The stdin of a hook that git feeds with ref lines ("<old> <new> <ref>"): pre-push and reference-transaction.
const READS_STDIN = ['pre-push', 'reference-transaction'];

// The change that a blocked git operation would deliver, or null when the operation delivers none. A ref update delivers a
// commit when its new value is a commit that no local branch or remote-tracking branch holds yet.
function changeKind(name, config, args, input, root) {
  if (name === 'pre-commit') return 'commit';
  if (name === 'pre-push') return 'push';
  if (config.mode === 'strict' && args[0] === 'prepared' && introducesCommit(root, input)) return 'commit';
  return null;
}

/** True when a ref update of the input (ref lines of reference-transaction) introduces a commit no branch holds yet. */
export function introducesCommit(root, input) {
  for (const line of input.split('\n')) {
    const [, next, ref] = line.trim().split(' ');
    // A symbolic ref update sends `ref:<name>` as its new value: it moves no commit.
    if (!ref || !(ref === 'HEAD' || ref.startsWith('refs/heads/')) || ZERO_OID.test(next) || !OBJECT_ID.test(next)) continue;
    const holders = gitOptional(root, ['for-each-ref', '--contains', next, '--format=%(refname)', 'refs/heads', 'refs/remotes']);
    // A commit that no branch holds is new. When git cannot tell, the update is treated as new: the window fails closed.
    if (holders === null || holders.trim() === '') return true;
  }
  return false;
}

// The identity of a commit: the parent, the branch, the tree of the index and the staged diff. A commit blocked by
// pre-commit and by reference-transaction has the same identity, so it is one ledger entry.
function commitIdentity(root) {
  return {
    head: gitOptional(root, ['rev-parse', '-q', '--verify', 'HEAD'])?.trim() ?? null,
    branch: gitOptional(root, ['symbolic-ref', '-q', '--short', 'HEAD'])?.trim() ?? null,
    indexTree: gitOptional(root, ['write-tree'])?.trim() ?? null,
    diffSha256: digest(gitOptional(root, ['diff', '--cached', '--binary']) ?? ''),
  };
}

// The identity of a push: the HEAD commit and its tree, and the ref lines that git sends to pre-push.
function pushIdentity(root, input) {
  return {
    head: gitOptional(root, ['rev-parse', '-q', '--verify', 'HEAD'])?.trim() ?? null,
    branch: gitOptional(root, ['symbolic-ref', '-q', '--short', 'HEAD'])?.trim() ?? null,
    indexTree: gitOptional(root, ['rev-parse', '-q', '--verify', 'HEAD^{tree}'])?.trim() ?? null,
    diffSha256: digest(input),
  };
}

/** Records the change in the ledger once: the same checkout, heads, trees and diff is one entry, whatever its state. */
function recordChange(root, kind, identity, now) {
  const checkout = realpathSync(root);
  const changeId = digest(JSON.stringify([kind, checkout, identity.head, identity.branch, identity.indexTree, identity.diffSha256]));
  const existing = readLedger(root).find((entry) => entry.change_id === changeId);
  if (existing) return existing;
  const entry = { change_id: changeId, kind, ...identity, checkout, at: formatInstant(now), state: 'pending' };
  mkdirSync(stateDirOf(root), { recursive: true });
  appendFileSync(ledgerOf(root), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  return entry;
}

/** Refuses the git operation: records the change and prints where the window ends. Exit code 1 refuses git's hook. */
function refuse(root, kind, identity, next, now) {
  const entry = recordChange(root, kind, identity, now);
  const until = next === null ? 'no end date' : formatInstant(next);
  process.stderr.write(`change window: ${kind} blocked until ${until}, change ${entry.change_id} recorded\n`);
  return 1;
}

/**
 * The git hook wrapper: runs the replaced hook first and returns its exit code when it fails. Then, for a guarded hook and
 * an active window, the operation is refused and its change is recorded. A config that cannot be read refuses the operation.
 */
export function runClientHook({ name, previousDir, args }) {
  const input = READS_STDIN.includes(name) ? readFileSync(0, 'utf8') : undefined;
  const previous = runPreviousHook(name, previousDir, args, input);
  if (previous !== 0 || !GUARDED_HOOKS.includes(name)) return previous;
  const root = repoRoot(process.cwd());
  const config = readConfig(root);
  if (config === null) {
    // The hooks path is shared by all worktrees of the repository; a worktree without the config cannot tell the schedule.
    // A ref update that moves no new commit (git worktree add points its ref at a commit a branch holds) is let through.
    if (name === 'reference-transaction' && !introducesCommit(root, input)) return 0;
    process.stderr.write('change window: no change window config in this worktree; run omc change-window install here or uninstall\n');
    return 1;
  }
  const kind = changeKind(name, config, args, input, root);
  if (kind === null) return 0;
  const now = changeWindowNow(root);
  if (!isBlocked(now, config)) return 0;
  const identity = kind === 'push' ? pushIdentity(root, input) : commitIdentity(root);
  return refuse(root, kind, identity, nextEligibleAt(now, config), now);
}
