// Repository change window: a local schedule of blocked periods for commits and pushes.
// The design follows loopx capabilities/repository_change_window/README.md (Apache-2.0): blocked periods per weekday
// set and IANA timezone, git hooks that run the hook they replace first, and a ledger of pending changes.
// This module is hook-safe: it has no top-level await and imports only Node built-ins and the atomic writer.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
const WIRING_NAME = 'omc-change-window';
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
    return git(cwd, ['-c', 'core.fsmonitor=false', ...args]);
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

// Restores a key that the window replaced, but only while the key still holds the window's value. A value set after the install
// belongs to someone else: it is left in place and the user is told.
function restoreWindowConfig(root, key, previous) {
  const current = localConfig(root, key);
  if (!isWindowWiring(root, current, key === 'core.hooksPath' ? HOOKS_NAME : SSH_NAME)) {
    process.stderr.write(`change window: ${key} is ${current === null ? 'unset' : `"${current}"`}, not the window's value; left unchanged\n`);
    return false;
  }
  restoreLocalConfig(root, key, previous);
  return true;
}

// The git values that the window writes itself name its hooks directory or its SSH wrapper in the common directory. Such a value is
// recognised by its end once resolved against the root: the same when the repository moved or was copied, when the path is missing,
// and whatever its spelling (relative, trailing slash, shell quotes). The same rule decides install, adoption and uninstall.
function isWindowWiring(root, value, name) {
  if (value === null) return false;
  const text = value.trim();
  const unquoted = /^'(.*)'$/.exec(text) ?? /^"(.*)"$/.exec(text);
  const path = unquoted ? unquoted[1].replaceAll("'\\''", "'") : text;
  return resolve(root, path).replace(/\\/g, '/').endsWith(`/${WIRING_NAME}/${name}`);
}

// A saved value that names the window's own wiring is never kept as the previous one: the git default stands in for it.
function repairLocator(root, locator) {
  if (isWindowWiring(root, locator.previousHooksDir, HOOKS_NAME)) locator.previousHooksDir = null;
  if (isWindowWiring(root, locator.hooksPath, HOOKS_NAME)) locator.hooksPath = null;
  if (isWindowWiring(root, locator.sshLocal, SSH_NAME)) locator.sshLocal = null;
  if (isWindowWiring(root, locator.sshPrevious, SSH_NAME)) locator.sshPrevious = null;
}

// Reinstall and partial uninstall: a git value that the user set after the install is neither the window's value nor the saved
// one. It becomes the saved value, so the window runs it and the last uninstall gives it back.
function adoptUserWiring(root, locator) {
  const hooksPath = localConfig(root, 'core.hooksPath');
  if (hooksPath !== hooksDirOf(root) && hooksPath !== locator.hooksPath && !isWindowWiring(root, hooksPath, HOOKS_NAME)) {
    locator.hooksPath = hooksPath;
    locator.previousHooksDir = previousHooksDirOf(root);
  }
  const sshCommand = localConfig(root, 'core.sshCommand');
  if (sshCommand !== shellQuote(sshWrapperOf(root)) && sshCommand !== locator.sshLocal && !isWindowWiring(root, sshCommand, SSH_NAME)) {
    locator.sshLocal = sshCommand;
    const effective = gitOptional(root, ['config', '--get', 'core.sshCommand']);
    locator.sshPrevious = effective === null ? null : effective.replace(/\n$/, '');
  }
}

// The hooks directory git uses without the window: the configured one, or the default of the repository.
function effectiveHooksDir(root) {
  return resolve(root, git(root, ['rev-parse', '--git-path', HOOKS_NAME]).replace(/\n$/, ''));
}

// The hooks directory that the window replaces, as the locator stores it. A relative core.hooksPath is kept as written: it names
// a directory of each worktree, so the worktree that runs the hook resolves it. Other values are resolved here. Without a
// core.hooksPath the value is null: the default is the hooks directory of the common directory, computed at each install and
// verify, so a moved or copied repository never keeps the path of the old one.
function previousHooksDirOf(root) {
  const configured = gitOptional(root, ['config', '--type=path', '--get', 'core.hooksPath']);
  return configured === null ? null : configured.replace(/\n$/, '');
}

// The hooks directory that the window replaces in `root`: the value the locator stores, or the default of the common directory.
function previousHooksDirFor(root, locator) {
  return locator.previousHooksDir ?? join(commonDirOf(root), HOOKS_NAME);
}

function stateDirOf(root) {
  return join(root, STATE_DIR);
}

// A worktree listed in the locator belongs to this repository only when its git common directory is ours. A copied .git (cp -r)
// still lists the worktrees of the original, and uninstall in the copy must not keep the window for them.
function isOwnWorktree(root, worktree) {
  if (worktree === root) return true;
  const common = gitOptional(worktree, ['rev-parse', '--git-common-dir']);
  // git cannot tell where a worktree of a moved repository keeps its common directory, so the worktree stays listed while its config exists.
  if (common === null) return existsSync(configOf(worktree));
  return realpathSync(resolve(worktree, common.replace(/\n$/, ''))) === realpathSync(commonDirOf(root));
}

// The hooks, the SSH wrapper and the locator are shared by every worktree of the repository, so they live in the git common
// directory. Removing a worktree or running `git clean` in one does not remove them, so git keeps running the replaced hooks.
function commonDirOf(root) {
  return resolve(root, git(root, ['rev-parse', '--git-common-dir']).replace(/\n$/, ''));
}

function wiringDirOf(root) {
  return join(commonDirOf(root), WIRING_NAME);
}

function hooksDirOf(root) {
  return join(wiringDirOf(root), HOOKS_NAME);
}

function locatorOf(root) {
  return join(wiringDirOf(root), LOCATOR_NAME);
}

function sshWrapperOf(root) {
  return join(wiringDirOf(root), SSH_NAME);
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

/**
 * The config that governs `root`: its own, or else the config of a worktree that still has the window installed. The window
 * belongs to the repository, so a worktree without a config of its own is not left unguarded.
 */
export function effectiveConfig(root) {
  const own = readConfig(root);
  if (own !== null) return own;
  for (const worktree of readLocator(root)?.worktrees ?? []) {
    const config = readConfig(worktree);
    if (config !== null) return config;
  }
  return null;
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
 * The wiring belongs to the repository. Its previous values are kept once in the locator, and every installing worktree is
 * listed there, so install and uninstall in any order restore the values that were in place before the first install.
 */
export function installChangeWindow(root, config) {
  const hooksDir = hooksDirOf(root);
  let locator = readLocator(root);
  if (locator === null) {
    if (resolve(effectiveHooksDir(root)) === resolve(hooksDir)) {
      throw new ChangeWindowError('the previous hooks directory is the change window directory; run uninstall first');
    }
    const sshEffective = gitOptional(root, ['config', '--get', 'core.sshCommand']);
    locator = {
      version: 2,
      hooksPath: localConfig(root, 'core.hooksPath'),
      previousHooksDir: previousHooksDirOf(root),
      sshManaged: false,
      sshLocal: localConfig(root, 'core.sshCommand'),
      sshPrevious: sshEffective === null ? null : sshEffective.replace(/\n$/, ''),
      worktrees: [],
    };
  } else {
    locator.worktrees = locator.worktrees.filter((worktree) => isOwnWorktree(root, worktree));
    adoptUserWiring(root, locator);
  }
  repairLocator(root, locator);
  const template = readFileSync(scriptPath('change-window-hooks', WRAPPER_NAME), 'utf8');
  const entry = scriptPath(ENTRY_NAME);
  mkdirSync(dirname(configOf(root)), { recursive: true });
  atomicWriteFileSync(configOf(root), `${JSON.stringify(config, null, 2)}\n`);
  if (!locator.worktrees.includes(root)) locator.worktrees.push(root);
  mkdirSync(hooksDir, { recursive: true });
  syncSshWiring(root, locator, entry);
  for (const name of CLIENT_HOOKS) {
    writeWrapper(join(hooksDir, name), template, {
      NODE: process.execPath,
      ENTRY: entry,
      HOOK: name,
      PREVIOUS: previousHooksDirFor(root, locator),
    });
  }
  git(root, ['config', '--local', 'core.hooksPath', hooksDir]);
  atomicWriteFileSync(locatorOf(root), `${JSON.stringify(locator, null, 2)}\n`);
  return { hooksDir };
}

// The SSH wrapper routes SSH commands while a strict window is installed in any worktree; otherwise core.sshCommand is restored.
// The command it runs is the effective core.sshCommand of the install (global, included or local), or else GIT_SSH read at run
// time: git ignores GIT_SSH once core.sshCommand is set, so the wrapper must reproduce that order.
function syncSshWiring(root, locator, entry) {
  const strict = locator.worktrees.some((worktree) => readConfig(worktree)?.mode === 'strict');
  if (strict) {
    const command = locator.sshPrevious ?? '"${GIT_SSH:-ssh}"';
    writeWrapper(sshWrapperOf(root), readFileSync(scriptPath('change-window-hooks', SSH_TEMPLATE_NAME), 'utf8'), {
      NODE: process.execPath,
      ENTRY: entry,
      COMMAND: `${command} "$@"`,
    });
    git(root, ['config', '--local', 'core.sshCommand', shellQuote(sshWrapperOf(root))]);
    locator.sshManaged = true;
  } else if (locator.sshManaged) {
    restoreWindowConfig(root, 'core.sshCommand', locator.sshLocal);
    rmSync(sshWrapperOf(root), { force: true });
    locator.sshManaged = false;
  }
}

/**
 * Removes the window of `root`. The wiring stays while another worktree still has the window installed, and is removed with
 * the git values restored once no worktree has it. `installed` tells whether `root` was in the install, and `remaining` lists
 * the worktrees that still have the window. Both are empty or false when none is installed. `left` names the git settings that
 * were changed after the install and are kept, so the caller must not report them as restored. `unreadable` names the config files of
 * the remaining worktrees that git cannot read: deleting one releases that worktree, since git cannot tell whether it still has the window.
 */
export function uninstallChangeWindow(root) {
  const locator = readLocator(root);
  if (locator === null) return { installed: false, remaining: [], unreadable: [], left: [], restored: false };
  const installed = locator.worktrees.includes(root);
  rmSync(configOf(root), { force: true });
  locator.worktrees = locator.worktrees.filter((worktree) => worktree !== root && existsSync(configOf(worktree)) && isOwnWorktree(root, worktree));
  if (locator.worktrees.length > 0) {
    adoptUserWiring(root, locator);
    syncSshWiring(root, locator, scriptPath(ENTRY_NAME));
    atomicWriteFileSync(locatorOf(root), `${JSON.stringify(locator, null, 2)}\n`);
    const unreadable = locator.worktrees.filter((worktree) => gitOptional(worktree, ['rev-parse', '--git-common-dir']) === null);
    return { installed, remaining: [...locator.worktrees], unreadable: unreadable.map((worktree) => configOf(worktree)), left: [], restored: false };
  }
  const left = [];
  if (!restoreWindowConfig(root, 'core.hooksPath', locator.hooksPath)) left.push('core.hooksPath');
  if (locator.sshManaged && !restoreWindowConfig(root, 'core.sshCommand', locator.sshLocal)) {
    left.push('core.sshCommand');
  }
  rmSync(wiringDirOf(root), { recursive: true, force: true });
  return { installed, remaining: [], unreadable: [], left, restored: true };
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
export function verifyChangeWindow(root, platform = process.platform) {
  const locator = readLocator(root);
  if (locator === null) return ['not installed: the locator is missing'];
  const problems = [];
  // Node reports every file on Windows as mode 0666, so the mode is checked on POSIX only.
  if (platform !== 'win32' && (statSync(locatorOf(root)).mode & 0o777) !== 0o600) {
    problems.push('the locator is not mode 0600');
  }
  if (!locator.worktrees.includes(root)) problems.push('this worktree is not listed as installed; run install here or uninstall');
  const previous = resolve(root, previousHooksDirFor(root, locator));
  if (!existsSync(previous)) problems.push(`the previous hooks directory ${previous} does not exist in this worktree; its hooks do not run here`);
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

/**
 * The program and arguments that run a hook file. Windows does not start a script by its shebang, so the hook goes through sh,
 * as git runs its own hook scripts there.
 */
export function hookCommand(hook, args, platform = process.platform) {
  return platform === 'win32' ? { command: 'sh', args: [hook, ...args] } : { command: hook, args };
}

/** Runs the hook that the window replaced, with the git arguments and standard input. Its exit code is returned. */
// Set in the environment of a previous hook that a wrapper runs: the hook name, its directory as the wrapper holds it (relative or absolute,
// resolved in the worktree only to run the hook) and the repository root. A wrapper that
// finds its own hook, directory and repository there was called by that hook, so it does not run the hook again and only checks the
// window. The repository is part of the key: a hook that commits in another repository sharing the hooks directory runs its hook.
const RUNNING_PREVIOUS_ENV = 'OMC_CHANGE_WINDOW_RUNNING_PREVIOUS';

function runPreviousHook(root, name, previousDir, args, input) {
  const running = `${name}\n${previousDir}\n${root}`;
  if (process.env[RUNNING_PREVIOUS_ENV] === running) return 0;
  const directory = resolve(root, previousDir);
  if (!existsSync(directory)) {
    process.stderr.write(`change window: the previous hooks directory ${directory} does not exist; its hooks do not run\n`);
    return 0;
  }
  const hook = join(directory, name);
  if (!isExecutable(hook)) return 0;
  const { command, args: argv } = hookCommand(hook, args);
  const env = { ...process.env, [RUNNING_PREVIOUS_ENV]: running };
  const result = input === undefined
    ? spawnSync(command, argv, { stdio: 'inherit', env })
    : spawnSync(command, argv, { input, stdio: ['pipe', 'inherit', 'inherit'], env });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

/** The window in `root` at `now`: whether it is installed, its config, whether it blocks now, and the pending changes. */
export function windowStatus(root, now) {
  const installed = readLocator(root) !== null;
  const config = effectiveConfig(root);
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

// The walk over a branch is bounded: a pending change lands on the tip, so its commit is among the newest; a larger walk
// overflows git's output buffer and the change stays pending.
const RECENT_COMMITS = 2000;

function parentsOf(root, sha) {
  const line = gitOptional(root, ['rev-list', '--parents', '-n', '1', sha]);
  return line === null ? [] : line.trim().split(' ').slice(1);
}

// A commit change lands when a commit outside the refused HEAD has the refused index tree and the refused parent. The refused
// HEAD itself never lands a change: a record made on a clean checkout is not a commit that was created.
function commitLanded(root, entry) {
  if (!entry.branch || !entry.indexTree) return false;
  const [head = null] = entry.heads;
  const args = ['log', `--max-count=${RECENT_COMMITS}`, '--format=%T %P', `refs/heads/${entry.branch}`];
  if (head !== null) args.push('--not', head);
  const lines = gitOptional(root, args);
  if (lines === null) return false;
  const headParents = head === null ? [] : parentsOf(root, head);
  return lines.split('\n').some((line) => {
    const [tree, ...rest] = line.split(' ');
    if (tree !== entry.indexTree) return false;
    const parents = rest.filter((parent) => parent !== '');
    if (head === null) return parents.length === 0;
    const sameParents = parents.length === headParents.length && parents.every((parent, index) => parent === headParents[index]);
    return parents.includes(head) || sameParents;
  });
}

// A push is landed when the remote-tracking ref of each branch it sent holds the commit it sent. The target is the remote and the
// remote ref of the pre-push line. A push that is not a fast forward, or whose replaced sha is not known locally, lands only when that ref holds
// the sent commit and did not hold it when the push was refused. A push
// without a known target (the SSH route, a tag) and a push with a deletion stay pending.
function pushLanded(root, entry) {
  if (!entry.remote || entry.pushes.length === 0) return false;
  return entry.pushes.every(({ ref, sha, remoteSha, trackedSha }) => {
    if (ZERO_OID.test(sha) || !ref.startsWith('refs/heads/')) return false;
    const tracking = `refs/remotes/${entry.remote}/${ref.slice('refs/heads/'.length)}`;
    if (!isFastForward(root, remoteSha, sha)) {
      // The ref held the sent sha when the push was refused: that says nothing about this push, so the entry waits for resolve.
      if (trackedSha === sha) return false;
      return trackedShaOf(root, entry.remote, ref) === sha;
    }
    // The tracking ref already held the sent commit when the push was refused, so that refusal says nothing about this push. A branch
    // deleted on the remote keeps its stale tracking ref, and the entry then waits for resolve, as in the branch above.
    if (trackedSha && isAncestor(root, sha, trackedSha)) return false;
    const holders = gitOptional(root, ['for-each-ref', '--contains', sha, '--format=%(refname)', tracking]);
    return holders !== null && holders.split('\n').includes(tracking);
  });
}

// A push creates its ref (zero remote sha) or moves it forward when the replaced sha is an ancestor of the sent one. An unknown
// remote sha is not a fast forward.
function isFastForward(root, remoteSha, sha) {
  if (ZERO_OID.test(remoteSha)) return true;
  return isAncestor(root, remoteSha, sha);
}

// True when `ancestor` is `descendant` or one of its ancestors. An object id that is not known is not an ancestor.
function isAncestor(root, ancestor, descendant) {
  return OBJECT_ID.test(ancestor ?? '') && gitOptional(root, ['merge-base', '--is-ancestor', ancestor, descendant]) !== null;
}

function changeLanded(root, entry) {
  return entry.kind === 'push' ? pushLanded(root, entry) : commitLanded(root, entry);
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
  const config = effectiveConfig(root);
  if (config === null) {
    if (readLocator(root) === null) return 0;
    process.stderr.write(NO_CONFIG_MESSAGE);
    return 1;
  }
  if (config.mode !== 'strict') return 0;
  const now = changeWindowNow(root);
  if (!isBlocked(now, config)) return 0;
  // git sends the ref lines to the remote through this route, not to the hook, so the commits of the push are not known here.
  return refuse(root, 'push', sshPushIdentity(root), nextEligibleAt(now, config), now);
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
const GUARDED_HOOKS = ['pre-commit', 'pre-merge-commit', 'pre-push', 'reference-transaction'];

const NO_CONFIG_MESSAGE = 'change window: no change window config is left in this repository; run omc change-window install here or uninstall\n';

// The stdin of a hook that git feeds with ref lines ("<old> <new> <ref>"): pre-push and reference-transaction.
const READS_STDIN = ['pre-push', 'reference-transaction'];

// The change that a blocked git operation would deliver, or null when the operation delivers none. A ref update delivers a
// commit when its new value is a commit that no local branch or remote-tracking branch holds yet.
function changeKind(name, config, args, input, root) {
  if (name === 'pre-commit' || name === 'pre-merge-commit') return 'commit';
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
    const holders = gitOptional(root, ['for-each-ref', '--contains', next, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']);
    // A commit that no branch, remote-tracking branch or tag holds is new. When git cannot tell, the update is treated as new: the window fails closed.
    if (holders === null || holders.trim() === '') return true;
  }
  return false;
}

// The identity of a commit: the parent, the branch, the tree of the index and the staged diff. A commit blocked by
// pre-commit and by reference-transaction has the same identity, so it is one ledger entry.
function commitIdentity(root) {
  const head = gitOptional(root, ['rev-parse', '-q', '--verify', 'HEAD'])?.trim() ?? null;
  return {
    heads: head === null ? [] : [head],
    branch: gitOptional(root, ['symbolic-ref', '-q', '--short', 'HEAD'])?.trim() ?? null,
    indexTree: gitOptional(root, ['write-tree'])?.trim() ?? null,
    diffSha256: digest(gitOptional(root, ['diff', '--cached', '--binary']) ?? ''),
  };
}

// The identity of a push: the commits that the ref lines of pre-push send, and the ref lines themselves. A push that sends no
// commit (it deletes a ref) has no heads, so its entry stays pending until it is resolved.
function pushIdentity(root, target, input) {
  const pushes = pushedRefs(input);
  const remote = configuredRemote(root, target);
  return {
    heads: pushes.filter((push) => !ZERO_OID.test(push.sha)).map((push) => push.sha),
    branch: gitOptional(root, ['symbolic-ref', '-q', '--short', 'HEAD'])?.trim() ?? null,
    indexTree: null,
    // An address is hashed without its credentials, and the ledger keeps neither the address nor a secret.
    diffSha256: digest(`${remote ?? withoutCredentials(target)}\n${input}`),
    remote,
    pushes: pushes.map((push) => ({ ...push, trackedSha: trackedShaOf(root, remote, push.ref) })),
  };
}

// The sha that the remote-tracking ref of a pushed branch holds, or null. A refused push keeps it, so that reconcile can tell whether
// the ref already held the sent commit before the push.
function trackedShaOf(root, remote, ref) {
  if (remote === null || !ref.startsWith('refs/heads/')) return null;
  return gitOptional(root, ['rev-parse', '-q', '--verify', `refs/remotes/${remote}/${ref.slice('refs/heads/'.length)}`])?.trim() ?? null;
}

// The name of a configured remote, or null: a push to an address names no remote.
function configuredRemote(root, target) {
  const names = gitOptional(root, ['remote']);
  return names !== null && names.split('\n').includes(target) ? target : null;
}

function withoutCredentials(address) {
  return String(address ?? '').replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1');
}

// The identity of a push on the SSH route. The route sees no commits, so each refusal is its own entry: the identity is unique.
function sshPushIdentity(root) {
  return {
    heads: [],
    branch: gitOptional(root, ['symbolic-ref', '-q', '--short', 'HEAD'])?.trim() ?? null,
    indexTree: null,
    diffSha256: digest(randomUUID()),
  };
}

// The ref lines ("<local ref> <local sha> <remote ref> <remote sha>") of a push: the sha sent, the remote ref and the remote sha it
// replaces. A deletion sends the zero sha and is kept, so that the push stays pending.
function pushedRefs(input) {
  const pushes = [];
  for (const line of input.split('\n')) {
    const [, sha = '', ref = '', remoteSha = ''] = line.trim().split(' ');
    if (OBJECT_ID.test(sha) && ref !== '') pushes.push({ ref, sha, remoteSha });
  }
  return pushes;
}

/** Records the change in the ledger once: the same checkout, heads, trees and diff is one entry, whatever its state. */
function recordChange(root, kind, identity, now) {
  const checkout = realpathSync(root);
  const changeId = digest(JSON.stringify([kind, checkout, identity.heads, identity.branch, identity.indexTree, identity.diffSha256]));
  const entries = readLedger(root);
  const existing = entries.find((entry) => entry.change_id === changeId);
  if (existing) {
    if (existing.state === 'pending') return existing;
    // The same change refused again is open again: the operation was refused, so the change is still not delivered.
    const reopened = { ...existing, ...identity, state: 'pending', resolvedAt: undefined };
    writeLedger(root, entries.map((entry) => (entry.change_id === changeId ? reopened : entry)));
    return reopened;
  }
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
  const root = repoRoot(process.cwd());
  const previous = runPreviousHook(root, name, previousDir, args, input);
  if (previous !== 0 || !GUARDED_HOOKS.includes(name)) return previous;
  const config = effectiveConfig(root);
  if (config === null) {
    // Without a config only a ref update that creates a commit is refused. Fetch, branch and the other ref updates pass.
    if (name === 'reference-transaction' && (args[0] !== 'prepared' || !introducesCommit(root, input))) return 0;
    process.stderr.write(NO_CONFIG_MESSAGE);
    return 1;
  }
  const kind = changeKind(name, config, args, input, root);
  if (kind === null) return 0;
  const now = changeWindowNow(root);
  if (!isBlocked(now, config)) return 0;
  const identity = kind === 'push' ? pushIdentity(root, args[0] ?? null, input) : commitIdentity(root);
  return refuse(root, kind, identity, nextEligibleAt(now, config), now);
}
