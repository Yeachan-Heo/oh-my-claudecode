import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexModelDiscovery } from '../../lib/codex-model-discovery.js';
import { killProcessTreeSync } from '../../platform/process-utils.js';
import type { TeamCliAccount } from '../../shared/types.js';
import {
  codexTrustsFolder,
  nextFreeAccount,
  probeCodexSignIn,
  type NextFreeAccountOptions,
} from '../codex-account-choice.js';
import { readCodexAccount } from '../codex-account-check.js';
import { readRestingAccounts, restCliAccount } from '../cli-account-rest.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn() };
});

vi.mock('../../platform/process-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/process-utils.js')>()),
  killProcessTreeSync: vi.fn(() => true),
}));

vi.mock('../codex-account-check.js', () => ({ readCodexAccount: vi.fn() }));

const NOW = Date.parse('2026-12-31T02:00:00.000Z');
const HOUR = 60 * 60_000;
const RESET = Date.parse('2026-12-31T03:00:00.000Z');
const EARLY_RESET = Date.parse('2026-12-31T02:30:00.000Z');
const WORK = '/work/repo';
/** A launch binary outside PATH: the sign-in check must start this one. */
const CODEX_BIN = '/opt/codex/bin/codex';
const FAKE_PID = 4242;
const MANAGED_ENV = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;

type FakeOutcome = number | 'error' | 'hang';
interface LimitWindow {
  usedPercent: number;
  resetsAt: number | null;
}

const saved = new Map<string, string | undefined>();
const outcomes = new Map<string, FakeOutcome>();
const limits = new Map<string, LimitWindow[]>();
let root = '';
let a = '';
let b = '';
let c = '';

/** A spawned process that answers with the outcome set for its Codex home. */
function fakeChild(spawnOptions: SpawnOptions): ChildProcess {
  const home = spawnOptions.env?.CODEX_HOME ?? '';
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(), pid: FAKE_PID }) as unknown as ChildProcess;
  const outcome = outcomes.get(home) ?? 0;
  if (outcome === 'error') queueMicrotask(() => child.emit('error', new Error('spawn codex ENOENT')));
  else if (outcome !== 'hang') queueMicrotask(() => child.emit('exit', outcome));
  return child;
}

/** The listeners of a process event, as the handlers of this test call them. */
function listenersOf(event: 'exit' | 'SIGINT' | 'SIGHUP'): Array<(...args: unknown[]) => void> {
  // process.listeners has overloads for literal event names only, so each name is passed on its own.
  const listeners =
    event === 'exit' ? process.listeners('exit') : event === 'SIGINT' ? process.listeners('SIGINT') : process.listeners('SIGHUP');
  return listeners as Array<(...args: unknown[]) => void>;
}

function spawnCalls(): unknown[][] {
  return vi.mocked(spawn).mock.calls;
}

function discovery(windows: LimitWindow[] | undefined): CodexModelDiscovery {
  const result: CodexModelDiscovery = { models: [], entitlement: 'unverified' };
  if (windows !== undefined) result.rateLimits = windows.map((window) => ({ minutes: 300, ...window }));
  return result;
}

function account(id: string, dir: string): TeamCliAccount {
  return { id, type: 'cli', key: { dir } };
}

function writeConfig(home: string, content: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.toml'), content);
}

/** Trusts `folder` under a TOML literal key, so that Windows paths need no escapes. */
function trust(home: string, folder: string): void {
  writeConfig(home, `[projects.'${folder}']\ntrust_level = "trusted"\n`);
}

/** Runs `run` while process.platform reads win32, then restores the platform. */
async function onWindows<T>(run: () => T | Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    return await run();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

function options(overrides: Partial<NextFreeAccountOptions> = {}): NextFreeAccountOptions {
  return {
    accounts: [account('codex-1', a), account('codex-2', b), account('codex-3', c)],
    current: 'codex-1',
    currentHome: a,
    binary: CODEX_BIN,
    folders: [WORK],
    allowCurrent: false,
    now: NOW,
    ...overrides,
  };
}

beforeEach(() => {
  for (const key of MANAGED_ENV) saved.set(key, process.env[key]);
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'codex-account-choice-')));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = join(root, 'omc');

  a = join(root, 'codex-a');
  b = join(root, 'codex-b');
  c = join(root, 'codex-c');
  for (const dir of [a, b, c]) mkdirSync(dir, { recursive: true });

  outcomes.clear();
  limits.clear();

  vi.mocked(spawn).mockClear();
  vi.mocked(spawn).mockImplementation(((_command: string, _args: readonly string[], spawnOptions: SpawnOptions) =>
    fakeChild(spawnOptions)) as unknown as typeof spawn);
  vi.mocked(killProcessTreeSync).mockClear();

  vi.mocked(readCodexAccount).mockReset();
  vi.mocked(readCodexAccount).mockImplementation(async (readOptions) => discovery(limits.get(readOptions.home)));
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of MANAGED_ENV) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(root, { recursive: true, force: true });
});

describe('probeCodexSignIn', () => {
  it('is signed_in when codex login status exits 0 for the home, with no output piped', async () => {
    outcomes.set(a, 0);

    await expect(probeCodexSignIn(CODEX_BIN, a)).resolves.toBe('signed_in');

    expect(spawnCalls()).toEqual([
      [CODEX_BIN, ['login', 'status'], expect.objectContaining({ stdio: 'ignore', env: expect.objectContaining({ CODEX_HOME: a }) })],
    ]);
  });

  it('is signed_out when codex exits with a code other than 0', async () => {
    outcomes.set(a, 1);

    await expect(probeCodexSignIn(CODEX_BIN, a)).resolves.toBe('signed_out');
  });

  it('is signed_out when codex cannot be started', async () => {
    outcomes.set(a, 'error');

    await expect(probeCodexSignIn(CODEX_BIN, a)).resolves.toBe('signed_out');
  });

  it('is signed_out, and ends the whole process tree of codex, when codex does not exit within 10 seconds', async () => {
    vi.useFakeTimers();
    outcomes.set(a, 'hang');

    const answer = probeCodexSignIn(CODEX_BIN, a);
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(answer).resolves.toBe('signed_out');
    expect(killProcessTreeSync).toHaveBeenCalledWith(FAKE_PID, 'SIGKILL');
    expect(spawnCalls()).toEqual([
      [CODEX_BIN, ['login', 'status'], expect.objectContaining({ detached: process.platform !== 'win32' })],
    ]);
  });

  it('starts a .cmd binary through cmd.exe on Windows, with the arguments after its path', async () => {
    const shim = join(root, 'bin', 'codex.cmd');
    mkdirSync(dirname(shim), { recursive: true });
    writeFileSync(shim, '@echo off\r\ncodex.exe %*\r\n');
    outcomes.set(a, 0);

    await expect(onWindows(() => probeCodexSignIn(shim, a))).resolves.toBe('signed_in');

    expect(spawnCalls()).toEqual([
      [
        expect.stringMatching(/cmd(\.exe)?$/i),
        ['/d', '/s', '/c', expect.stringContaining(`"${shim}" "login" "status"`)],
        expect.objectContaining({ windowsVerbatimArguments: true }),
      ],
    ]);
  });

  it('ends codex when omc exits while it runs, and removes the exit handler once the probe settles', async () => {
    vi.useFakeTimers();
    outcomes.set(a, 'hang');
    const exitsBefore = listenersOf('exit');

    const answer = probeCodexSignIn(CODEX_BIN, a);
    const [onExit] = listenersOf('exit').filter((listener) => !exitsBefore.includes(listener));
    expect(onExit).toBeDefined();
    onExit!();

    expect(killProcessTreeSync).toHaveBeenCalledWith(FAKE_PID, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(answer).resolves.toBe('signed_out');
    expect(listenersOf('exit')).toEqual(exitsBefore);
  });

  it('ends codex on an interrupt and passes the signal on when no other listener is left, then removes its handlers', async () => {
    vi.useFakeTimers();
    outcomes.set(a, 'hang');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const others = listenersOf('SIGINT');
    process.removeAllListeners('SIGINT');
    try {
      const answer = probeCodexSignIn(CODEX_BIN, a);
      const [onInterrupt] = listenersOf('SIGINT');
      expect(onInterrupt).toBeDefined();
      onInterrupt!('SIGINT');

      expect(killProcessTreeSync).toHaveBeenCalledWith(FAKE_PID, 'SIGKILL');
      expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
      await expect(answer).resolves.toBe('interrupted');
      expect(listenersOf('SIGINT')).toEqual([]);
    } finally {
      for (const listener of others) process.on('SIGINT', listener);
      kill.mockRestore();
    }
  });

  it('is interrupted, and does not re-raise the signal, while another once listener of the signal is still to run', async () => {
    vi.useFakeTimers();
    outcomes.set(a, 'hang');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const others = listenersOf('SIGINT');
    process.removeAllListeners('SIGINT');
    const cleanup = vi.fn();
    process.once('SIGINT', cleanup);
    try {
      const answer = probeCodexSignIn(CODEX_BIN, a);
      process.emit('SIGINT', 'SIGINT');

      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(kill).not.toHaveBeenCalled();
      await expect(answer).resolves.toBe('interrupted');
    } finally {
      process.removeListener('SIGINT', cleanup);
      for (const listener of others) process.on('SIGINT', listener);
      kill.mockRestore();
    }
  });

  it('exits with 129 on Windows when SIGHUP has no other listener, instead of raising it again', async () => {
    outcomes.set(a, 'hang');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('SIGHUP cannot be sent on Windows');
    });
    const others = listenersOf('SIGHUP');
    process.removeAllListeners('SIGHUP');
    try {
      const answer = await onWindows(() => {
        const pending = probeCodexSignIn(CODEX_BIN, a);
        process.emit('SIGHUP', 'SIGHUP');
        return pending;
      });

      expect(exit).toHaveBeenCalledWith(129);
      expect(kill).not.toHaveBeenCalled();
      expect(answer).toBe('interrupted');
    } finally {
      for (const listener of others) process.on('SIGHUP', listener);
      exit.mockRestore();
      kill.mockRestore();
    }
  });
});

describe('codexTrustsFolder', () => {
  it('is true when the project table of one of the folders says trusted', () => {
    writeConfig(a, `[projects."/other"]\ntrust_level = "untrusted"\n\n[projects."${WORK}"]\ntrust_level = "trusted"\n`);

    expect(codexTrustsFolder(a, ['/missing', WORK])).toBe(true);
  });

  it('is false when the folder is trusted only in the table of another folder', () => {
    writeConfig(a, `[projects."/other"]\ntrust_level = "trusted"\n`);

    expect(codexTrustsFolder(a, [WORK])).toBe(false);
  });

  it('is false when the project table does not say trusted', () => {
    writeConfig(a, `[projects."${WORK}"]\ntrust_level = "untrusted"\n`);

    expect(codexTrustsFolder(a, [WORK])).toBe(false);
  });

  it('ends the project table at the next table header', () => {
    writeConfig(a, `[projects."${WORK}"]\nmodel = "gpt"\n\n[profiles.review]\ntrust_level = "trusted"\n`);

    expect(codexTrustsFolder(a, [WORK])).toBe(false);
  });

  it('is false when there is no config file', () => {
    mkdirSync(a, { recursive: true });

    expect(codexTrustsFolder(a, [WORK])).toBe(false);
  });

  it('is null when no folder is named', () => {
    writeConfig(a, `[projects."${WORK}"]\ntrust_level = "trusted"\n`);

    expect(codexTrustsFolder(a, [])).toBeNull();
  });

  it('is null when the config cannot be read', () => {
    mkdirSync(join(a, 'config.toml'), { recursive: true });

    expect(codexTrustsFolder(a, [WORK])).toBeNull();
  });

  it('matches the Windows key c:\\work\\repo to the folder C:/Work/Repo', async () => {
    writeConfig(a, `[projects.'c:\\work\\repo']\ntrust_level = "trusted"\n`);

    await expect(onWindows(() => codexTrustsFolder(a, ['C:/Work/Repo']))).resolves.toBe(true);
  });

  it('is true for a folder inside a repository whose root is trusted', () => {
    const repo = join(root, 'repo');
    const leader = join(repo, 'packages', 'leader');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(leader, { recursive: true });
    trust(a, repo);

    expect(codexTrustsFolder(a, [leader])).toBe(true);
  });

  it('is true for a folder in a linked worktree whose main repository is trusted', () => {
    const main = join(root, 'main');
    const worktree = join(root, 'worktree');
    const admin = join(main, '.git', 'worktrees', 'worktree');
    mkdirSync(admin, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(admin, 'commondir'), '../..\n');
    writeFileSync(join(admin, 'gitdir'), `${join(worktree, '.git')}\n`);
    writeFileSync(join(worktree, '.git'), `gitdir: ${admin}\n`);
    trust(a, main);

    expect(codexTrustsFolder(a, [worktree])).toBe(true);
  });

  it('is false for a folder whose .git file names a worktree admin directory that does not link back', () => {
    const main = join(root, 'main');
    const forged = join(root, 'forged');
    const admin = join(main, '.git', 'worktrees', 'forged');
    mkdirSync(admin, { recursive: true });
    mkdirSync(forged, { recursive: true });
    writeFileSync(join(admin, 'commondir'), '../..\n');
    writeFileSync(join(admin, 'gitdir'), `${join(root, 'elsewhere', '.git')}\n`);
    writeFileSync(join(forged, '.git'), `gitdir: ${admin}\n`);
    trust(a, main);

    expect(codexTrustsFolder(a, [forged])).toBe(false);
  });

  it('lets the config table of the folder decide over the trust of its repository', () => {
    const repo = join(root, 'repo');
    const leader = join(repo, 'leader');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(leader, { recursive: true });
    writeConfig(a, `[projects.'${repo}']\ntrust_level = "trusted"\n\n[projects.'${leader}']\ntrust_level = "untrusted"\n`);

    // The repository itself is trusted, so the false below comes from the table of the leader, not from a key that did not match.
    expect(codexTrustsFolder(a, [repo])).toBe(true);
    expect(codexTrustsFolder(a, [leader])).toBe(false);
  });
});

describe('nextFreeAccount', () => {
  it('takes the account after the current one', async () => {
    await expect(nextFreeAccount(options())).resolves.toEqual(account('codex-2', b));
  });

  it('wraps round to the start of the list', async () => {
    await expect(nextFreeAccount(options({ current: 'codex-3', currentHome: c }))).resolves.toEqual(account('codex-1', a));
  });

  it('puts the current account last, and only takes it when allowCurrent is set', async () => {
    await restCliAccount('codex', c, new Date(NOW + HOUR).toISOString(), NOW);
    await restCliAccount('codex', a, new Date(NOW + HOUR).toISOString(), NOW);

    await expect(nextFreeAccount(options({ current: 'codex-2', currentHome: b }))).resolves.toEqual({
      none: true,
      earliestReset: new Date(NOW + HOUR).toISOString(),
      skipped: [
        { id: 'codex-3', reason: 'resting' },
        { id: 'codex-1', reason: 'resting' },
      ],
    });
    await expect(nextFreeAccount(options({ current: 'codex-2', currentHome: b, allowCurrent: true }))).resolves.toEqual(
      account('codex-2', b),
    );
  });

  it('treats a Codex home outside the list as the default account, which comes last', async () => {
    const accounts = [account('codex-2', b), account('codex-3', c)];
    await restCliAccount('codex', b, null, NOW);
    await restCliAccount('codex', c, null, NOW);

    await expect(
      nextFreeAccount(options({ accounts, current: 'default', currentHome: a, allowCurrent: true })),
    ).resolves.toEqual(account('default', a));
  });

  it('skips an account that rests and reports the earliest reset when none is free', async () => {
    await restCliAccount('codex', b, new Date(NOW + 2 * HOUR).toISOString(), NOW);
    await restCliAccount('codex', c, new Date(NOW + HOUR).toISOString(), NOW);

    await expect(nextFreeAccount(options())).resolves.toEqual({
      none: true,
      earliestReset: new Date(NOW + HOUR).toISOString(),
      skipped: [
        { id: 'codex-2', reason: 'resting' },
        { id: 'codex-3', reason: 'resting' },
      ],
    });
  });

  it('skips an account whose directory is missing', async () => {
    const accounts = [account('codex-1', a), account('codex-2', join(root, 'codex-missing'))];

    await expect(nextFreeAccount(options({ accounts }))).resolves.toEqual({
      none: true,
      skipped: [{ id: 'codex-2', reason: 'missing_dir' }],
    });
  });

  it('skips accounts that are not signed in, without reading their limits', async () => {
    outcomes.set(b, 1);
    outcomes.set(c, 1);

    await expect(nextFreeAccount(options())).resolves.toEqual({
      none: true,
      skipped: [
        { id: 'codex-2', reason: 'signed_out' },
        { id: 'codex-3', reason: 'signed_out' },
      ],
    });
    expect(readCodexAccount).not.toHaveBeenCalled();
  });

  it('ends the search on an interrupt without marking the probed account signed_out, and probes no next account', async () => {
    vi.useFakeTimers();
    outcomes.set(b, 'hang');
    outcomes.set(c, 0);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const others = listenersOf('SIGINT');
    process.removeAllListeners('SIGINT');
    try {
      const search = nextFreeAccount(options());
      // The probe of the first candidate, codex-2, has registered its interrupt listener, since nextFreeAccount starts it synchronously.
      process.emit('SIGINT', 'SIGINT');

      await expect(search).resolves.toEqual({ none: true, skipped: [] });
      expect(spawnCalls()).toHaveLength(1);
      expect(readCodexAccount).not.toHaveBeenCalled();
    } finally {
      for (const listener of others) process.on('SIGINT', listener);
      kill.mockRestore();
    }
  });

  it('skips an account that does not trust the folder when the current account does', async () => {
    trust(a, WORK);

    await expect(nextFreeAccount(options())).resolves.toEqual({
      none: true,
      skipped: [
        { id: 'codex-2', reason: 'folder_untrusted' },
        { id: 'codex-3', reason: 'folder_untrusted' },
      ],
    });
    expect(spawnCalls()).toEqual([]);
  });

  it('skips an account that does not trust the folder when the current account trusts it under a Windows key', async () => {
    await onWindows(async () => {
      writeConfig(a, `[projects.'c:\\work\\repo']\ntrust_level = "trusted"\n`);

      await expect(nextFreeAccount(options({ folders: ['C:/Work/Repo'] }))).resolves.toEqual({
        none: true,
        skipped: [
          { id: 'codex-2', reason: 'folder_untrusted' },
          { id: 'codex-3', reason: 'folder_untrusted' },
        ],
      });
    });
    expect(spawnCalls()).toEqual([]);
  });

  it('skips an account that does not trust the repository when the leader works in a subfolder of it', async () => {
    const repo = join(root, 'repo');
    const leader = join(repo, 'packages', 'leader');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(leader, { recursive: true });
    trust(a, repo);

    await expect(nextFreeAccount(options({ folders: [leader] }))).resolves.toEqual({
      none: true,
      skipped: [
        { id: 'codex-2', reason: 'folder_untrusted' },
        { id: 'codex-3', reason: 'folder_untrusted' },
      ],
    });
    expect(spawnCalls()).toEqual([]);
  });

  it('takes an account that does not trust the folder when the current account does not trust it either', async () => {
    await expect(nextFreeAccount(options())).resolves.toEqual(account('codex-2', b));
  });

  it('takes an account that trusts the folder when the current account trusts it', async () => {
    trust(a, WORK);
    trust(b, WORK);

    await expect(nextFreeAccount(options())).resolves.toEqual(account('codex-2', b));
  });

  it('skips an account whose app-server reports no signed-in account, though login status exits 0', async () => {
    outcomes.set(b, 0);
    const unauthorized: CodexModelDiscovery = {
      models: [],
      entitlement: 'unverified',
      reason: 'unauthorized',
      message: 'codex reports no signed-in account',
    };
    vi.mocked(readCodexAccount).mockImplementation(async (readOptions) =>
      readOptions.home === b ? unauthorized : discovery(limits.get(readOptions.home)),
    );

    await expect(nextFreeAccount(options({ accounts: [account('codex-1', a), account('codex-2', b)] }))).resolves.toEqual({
      none: true,
      skipped: [{ id: 'codex-2', reason: 'signed_out' }],
    });
  });

  it('rests an account whose window is full until its latest reset, and takes the next one', async () => {
    limits.set(b, [
      { usedPercent: 100, resetsAt: EARLY_RESET / 1000 },
      { usedPercent: 100, resetsAt: RESET / 1000 },
    ]);

    await expect(nextFreeAccount(options())).resolves.toEqual(account('codex-3', c));
    expect(readRestingAccounts(NOW)).toEqual([
      expect.objectContaining({ provider: 'codex', dir: b, until: new Date(RESET).toISOString(), reset_known: true }),
    ]);
  });

  it('rests an account whose full window gives no reset time for 60 minutes', async () => {
    limits.set(b, [{ usedPercent: 100, resetsAt: null }]);

    await expect(nextFreeAccount(options())).resolves.toEqual(account('codex-3', c));
    expect(readRestingAccounts(NOW)).toEqual([
      expect.objectContaining({ provider: 'codex', dir: b, until: new Date(NOW + HOUR).toISOString(), reset_known: false }),
    ]);
  });

  it('does not rest an account whose full window has already reset', async () => {
    limits.set(b, [{ usedPercent: 100, resetsAt: NOW / 1000 - 60 }]);

    await expect(nextFreeAccount(options())).resolves.toEqual(account('codex-2', b));
    expect(readRestingAccounts(NOW)).toEqual([]);
  });

  it('takes an account whose limits codex does not report', async () => {
    await expect(nextFreeAccount(options())).resolves.toEqual(account('codex-2', b));
  });

  it('starts the launch binary for the sign-in check, not a codex found on PATH', async () => {
    await expect(nextFreeAccount(options({ accounts: [account('codex-1', a), account('codex-2', b)] }))).resolves.toEqual(
      account('codex-2', b),
    );

    expect(spawnCalls()).toEqual([
      [CODEX_BIN, ['login', 'status'], expect.objectContaining({ env: expect.objectContaining({ CODEX_HOME: b }) })],
    ]);
  });

  it('asks codex for the limits of each candidate home, fresh', async () => {
    await nextFreeAccount(options());

    expect(readCodexAccount).toHaveBeenCalledWith({
      binary: CODEX_BIN,
      home: b,
      env: expect.objectContaining({ CODEX_HOME: b }),
      fresh: true,
    });
  });
});
