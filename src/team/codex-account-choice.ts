/**
 * Chooses the Codex account a team worker moves to when its current one is spent, and answers the questions that choice
 * rests on: whether an account is signed in, and whether its Codex config trusts the folders the worker works in.
 *
 * Nothing here writes to a Codex home. codex itself answers the sign-in question, and trust is the user's decision.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve as resolvePath, win32 } from 'node:path';
import { parseTomlTableHeader } from '../../scripts/lib/codex-config-names.mjs';
import { commandInvocation, findWindowsCommand } from '../../scripts/lib/windows-shim.mjs';
import { killProcessTreeSync } from '../platform/process-utils.js';
import type { TeamCliAccount } from '../shared/types.js';
import { readRestingAccounts, restCliAccount } from './cli-account-rest.js';
import { readCodexAccount } from './codex-account-check.js';

const PROVIDER = 'codex';
/** How long `codex login status` may run before the account counts as signed out. */
const SIGN_IN_TIMEOUT_MS = 10_000;
/** A window at this use or more has no room left, so the account rests until that window resets. */
const FULL_WINDOW_PERCENT = 100;
/** The trust line of a `[projects."<folder>"]` table. */
const TRUSTED_LEVEL = /^\s*trust_level\s*=\s*(?:"trusted"|'trusted')\s*(?:#.*)?$/;
/** Signals that end omc: a sign-in probe ends codex first, then the signal takes its course. */
const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

export type AccountSkipReason = 'resting' | 'missing_dir' | 'signed_out' | 'folder_untrusted';

/**
 * The answer of a sign-in probe. `interrupted` means omc was interrupted while the probe ran: the account is neither signed in nor
 * signed out, so it is not judged at all.
 */
export type SignInAnswer = 'signed_in' | 'signed_out' | 'interrupted';

export interface SkippedAccount {
  id: string;
  reason: AccountSkipReason;
}

/** No account is free. `earliestReset` is the first time a resting account is free again, when any rests. */
export interface NoFreeAccount {
  none: true;
  earliestReset?: string;
  skipped: SkippedAccount[];
}

export interface NextFreeAccountOptions {
  accounts: readonly TeamCliAccount[];
  /** Id of the account the worker runs on now; `default` when its Codex home is not one of `accounts`. */
  current: string;
  currentHome: string;
  /** Launch binary of the worker (launch_descriptor.binary). */
  binary: string;
  /** Folders the worker works in: its working_dir, its worktree_repo_root and the team's leader_cwd. */
  folders: readonly string[];
  /** Whether the current account itself may be chosen, as it is once its own limit has reset. */
  allowCurrent: boolean;
  now: number;
}

/**
 * Whether codex reports a sign-in for the Codex home: `codex login status` exits with 0. Its output and auth.json are not read.
 * Resolves `signed_out` when codex cannot be started, exits otherwise, or does not exit within the time limit; `signed_in` when it
 * exits with 0. On that timeout, and when omc exits or is interrupted while the probe runs, the whole process tree of codex is ended.
 * An interrupt resolves `interrupted`. Its listener is first in line, so the other listeners of the signal, once listeners included,
 * still run. The handlers are removed once the probe settles. When no other listener is left for an interrupt, it is passed on, so
 * omc exits as it would without the probe.
 */
export function probeCodexSignIn(binary: string, dir: string): Promise<SignInAnswer> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnCodex(binary, ['login', 'status'], { ...process.env, CODEX_HOME: dir });
    } catch {
      resolve('signed_out');
      return;
    }
    const endCodex = (): void => {
      if (child.pid !== undefined) killProcessTreeSync(child.pid, 'SIGKILL');
    };
    const onExit = (): void => endCodex();
    const onSignal = (signal: NodeJS.Signals): void => {
      // This listener runs first, so the listeners counted here are those of other code, including once listeners not yet run.
      const others = process.listenerCount(signal) - 1;
      endCodex();
      settle('interrupted');
      if (others > 0) return;
      // Windows cannot raise SIGHUP again, so omc exits with 129 (128 + SIGHUP) instead.
      if (signal === 'SIGHUP' && process.platform === 'win32') process.exit(129);
      else process.kill(process.pid, signal);
    };
    const settle = (answer: SignInAnswer): void => {
      clearTimeout(timer);
      process.off('exit', onExit);
      for (const signal of INTERRUPT_SIGNALS) process.off(signal, onSignal);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      endCodex();
      settle('signed_out');
    }, SIGN_IN_TIMEOUT_MS);
    process.on('exit', onExit);
    for (const signal of INTERRUPT_SIGNALS) process.prependListener(signal, onSignal);
    child.once('error', () => settle('signed_out'));
    child.once('exit', (code) => settle(code === 0 ? 'signed_in' : 'signed_out'));
  });
}

/**
 * Starts codex with the arguments and environment, with no output piped. A bare name is looked up on PATH on Windows, and a
 * .cmd or .bat shim starts through commandInvocation. On POSIX codex leads its own process group, so a timeout can end all of it.
 * Throws when the spawn is refused.
 */
function spawnCodex(binary: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const options: SpawnOptions = { stdio: 'ignore', env, windowsHide: true, detached: process.platform !== 'win32' };
  if (process.platform !== 'win32') return spawn(binary, args, options);
  const file = /[\\/]/.test(binary) ? binary : (findWindowsCommand(binary) ?? binary);
  const invocation = commandInvocation(file, args);
  return spawn(invocation.file, invocation.args, { ...options, windowsVerbatimArguments: invocation.windowsVerbatimArguments });
}

/**
 * The key codex files a project under in its config: on Windows the normalized path with its ASCII letters in lower case, as
 * codex writes it; elsewhere the path as it is.
 */
function projectKey(path: string): string {
  if (process.platform !== 'win32') return path;
  const normal = win32.normalize(path);
  const trimmed = normal.length > 3 && normal.endsWith('\\') ? normal.slice(0, -1) : normal;
  return trimmed.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** The real path of `folder`, or the folder itself when it does not exist. */
function realPathOf(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

/**
 * The root of the main repository a linked worktree belongs to, or undefined when `dotGit` (a .git file) is not such a link. Git
 * links the two ways: the admin directory lies in `<main>/.git/worktrees/`, its commondir names `<main>/.git`, and its gitdir file
 * names this .git file back. A .git file that fails this is the entry of a repository of its own.
 */
function linkedMainRootOf(dotGit: string): string | undefined {
  try {
    if (!lstatSync(dotGit).isFile()) return undefined;
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
    if (pointer === undefined) return undefined;
    const admin = realpathSync.native(resolvePath(dirname(dotGit), pointer));
    const mainGit = realpathSync.native(resolvePath(admin, readFileSync(join(admin, 'commondir'), 'utf8').trim()));
    if (basename(mainGit) !== '.git' || dirname(admin) !== join(mainGit, 'worktrees')) return undefined;
    const back = realpathSync.native(resolvePath(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trim()));
    return back === realpathSync.native(dotGit) ? dirname(mainGit) : undefined;
  } catch {
    return undefined;
  }
}

/** The nearest folder at or above `folder` that holds a .git entry, or undefined when none does. A linked worktree gives its main repository. */
function repositoryRootOf(folder: string): string | undefined {
  let dir = folder;
  while (!existsSync(join(dir, '.git'))) {
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return linkedMainRootOf(join(dir, '.git')) ?? dir;
}

/**
 * The project keys codex looks a folder up under, in its order: the folder itself (its real path, then as given), then the root of
 * the repository it lies in, since codex trusts a repository as a whole. The first key the config has decides.
 */
function trustKeysOf(folder: string): string[] {
  const real = realPathOf(folder);
  return [real, folder, repositoryRootOf(real), repositoryRootOf(folder)]
    .filter((path): path is string => path !== undefined)
    .map(projectKey);
}

/**
 * The trust of each `[projects."<folder>"]` table of a Codex config, keyed by projectKey: true when its trust_level is trusted, and
 * false for any other table, one without a trust level included.
 */
function projectTrustOf(text: string): Map<string, boolean> {
  const trust = new Map<string, boolean>();
  let project: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('[')) {
      const keys = parseTomlTableHeader(line);
      project = keys !== undefined && keys.length === 2 && keys[0] === 'projects' ? projectKey(keys[1] ?? '') : undefined;
      if (project !== undefined) trust.set(project, false);
    } else if (project !== undefined && TRUSTED_LEVEL.test(line)) {
      trust.set(project, true);
    }
  }
  return trust;
}

/**
 * Whether the Codex config of `home` trusts one of `folders`: for a folder, the first of its project keys the config has decides,
 * so a table of the folder itself outranks the trust of its repository. False when there is no config file. Null when no folder is
 * named, or when the config exists but cannot be read.
 */
export function codexTrustsFolder(home: string, folders: readonly string[]): boolean | null {
  const named = folders.filter((folder) => folder.length > 0);
  if (named.length === 0) return null;
  let text: string;
  try {
    text = readFileSync(join(home, 'config.toml'), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : null;
  }
  const trust = projectTrustOf(text);
  return named.some((folder) => {
    const key = trustKeysOf(folder).find((candidate) => trust.has(candidate));
    return key !== undefined && trust.get(key) === true;
  });
}

/**
 * The Codex account the worker moves to: the first account after `current` in `accounts`, wrapping round, with the current
 * account last and only when `allowCurrent` is set. An account is passed over when it rests, its directory is missing, codex
 * reports no sign-in or no signed-in account, or its config does not trust a folder that the current account trusts. A full usage
 * window rests the account until its latest reset, and the search goes on. An account whose limits codex does not report is taken.
 * An interrupt during a sign-in probe ends the search, and that account is not judged.
 */
export async function nextFreeAccount(options: NextFreeAccountOptions): Promise<TeamCliAccount | NoFreeAccount> {
  const { binary, folders, now } = options;
  const currentTrusted = codexTrustsFolder(options.currentHome, folders) === true;
  const skipped: SkippedAccount[] = [];
  const resetTimes: number[] = [];
  for (const account of candidatesOf(options)) {
    const { id, key: { dir } } = account;
    const resting = restingUntil(dir, now);
    if (resting !== undefined) {
      skipped.push({ id, reason: 'resting' });
      resetTimes.push(resting);
      continue;
    }
    if (!isDirectory(dir)) {
      skipped.push({ id, reason: 'missing_dir' });
      continue;
    }
    if (currentTrusted && codexTrustsFolder(dir, folders) === false) {
      skipped.push({ id, reason: 'folder_untrusted' });
      continue;
    }
    const answer = await probeCodexSignIn(binary, dir);
    // An interrupt ends the search before this account is judged, so no later account is probed.
    if (answer === 'interrupted') break;
    if (answer === 'signed_out') {
      skipped.push({ id, reason: 'signed_out' });
      continue;
    }
    const discovery = await readCodexAccount({ binary, home: dir, env: { ...process.env, CODEX_HOME: dir }, fresh: true });
    if (discovery.reason === 'unauthorized') {
      skipped.push({ id, reason: 'signed_out' });
      continue;
    }
    const full = (discovery.rateLimits ?? []).filter(
      (window) => window.usedPercent >= FULL_WINDOW_PERCENT && (window.resetsAt === null || window.resetsAt * 1000 > now),
    );
    if (full.length === 0) return account;
    await restCliAccount(PROVIDER, dir, resetOf(full), now);
    skipped.push({ id, reason: 'resting' });
    const rested = restingUntil(dir, now);
    if (rested !== undefined) resetTimes.push(rested);
  }
  const result: NoFreeAccount = { none: true, skipped };
  if (resetTimes.length > 0) result.earliestReset = new Date(Math.min(...resetTimes)).toISOString();
  return result;
}

/** The accounts in switch order: those after `current`, then those before it, then `current` itself when allowed. */
function candidatesOf({ accounts, current, currentHome, allowCurrent }: NextFreeAccountOptions): TeamCliAccount[] {
  const index = accounts.findIndex((account) => account.id === current);
  const others = index < 0 ? [...accounts] : [...accounts.slice(index + 1), ...accounts.slice(0, index)];
  if (!allowCurrent) return others;
  const self: TeamCliAccount = accounts.find((account) => account.id === current) ?? {
    id: current,
    type: 'cli',
    key: { dir: currentHome },
  };
  return [...others, self];
}

/** When the Codex account at `dir` rests until, in epoch milliseconds. Undefined when it does not rest at `now`. */
function restingUntil(dir: string, now: number): number | undefined {
  const record = readRestingAccounts(now).find((account) => account.provider === PROVIDER && account.dir === dir);
  return record === undefined ? undefined : Date.parse(record.until);
}

/**
 * The ISO time the latest of the windows resets (their reset times are epoch seconds). Null when one of them gives no reset
 * time, so the account rests for the unknown-reset period.
 */
function resetOf(windows: readonly { resetsAt: number | null }[]): string | null {
  let latest = 0;
  for (const window of windows) {
    if (window.resetsAt === null) return null;
    latest = Math.max(latest, window.resetsAt);
  }
  return new Date(latest * 1000).toISOString();
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
