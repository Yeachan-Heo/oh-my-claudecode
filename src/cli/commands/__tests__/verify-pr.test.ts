import { Command } from 'commander';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { watchStateDir } from '../../../features/verify-pr/prepare.js';
import { completeHead, loadWatchState, pollWatchGate, registerRound } from '../../../features/verify-pr/watch.js';
import { installFakeTools, prependPath, readDockerCalls, readGhCalls, setGhRules } from '../../../features/verify-pr/__tests__/fakes.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { VERIFY_PR_ENABLE_VARIABLE, verifyPrCommand } from '../verify-pr.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

/** Thrown in place of process.exit so the test can read the code the action chose. */
class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

let root: string;
let binDir: string;
let restorePath: () => void;
let savedSwitch: string | undefined;
let savedStateDir: string | undefined;
let stateDir: string;
let logs: string[];
let errors: string[];

beforeEach(() => {
  root = mkdtempSync(join(homedir(), 'verify-cli-test-'));
  binDir = join(root, 'bin');
  installFakeTools(binDir, join(root, 'home'));
  restorePath = prependPath(binDir);
  savedSwitch = process.env[VERIFY_PR_ENABLE_VARIABLE];
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = join(root, 'state-root');
  process.env[VERIFY_PR_ENABLE_VARIABLE] = '1';
  stateDir = watchStateDir(getOmcRoot());
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });
  vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
    throw new ExitSignal(code ?? 0);
  });
});

afterEach(() => {
  restorePath();
  if (savedSwitch === undefined) delete process.env[VERIFY_PR_ENABLE_VARIABLE];
  else process.env[VERIFY_PR_ENABLE_VARIABLE] = savedSwitch;
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** Runs one `omc verify-pr` line through the real command tree and returns the exit code the action chose. */
async function run(args: string[]): Promise<number> {
  const program = new Command();
  verifyPrCommand(program);
  try {
    await program.parseAsync(['node', 'omc', 'verify-pr', ...args]);
  } catch (error) {
    if (error instanceof ExitSignal) return error.code;
    throw error;
  }
  throw new Error('the verify-pr action returned without exiting');
}

describe('omc verify-pr switch', () => {
  const dir = join('round', 'pr7-verify-20261218-000000');
  const context = join('round', 'context.json');
  const refused: Array<[string, string[]]> = [
    ['check', ['check', dir, '--context', context, '--context-sha256', 'a'.repeat(64)]],
    ['prepare', ['prepare', '7', '--repo', 'octo/repo', '--execution', 'host', '--trust-pr-head', '--context-out', context]],
    ['start', ['start', '--context', context]],
    ['exec', ['exec', dir, 'node', '-e', 'process.exit(0)']],
    ['stop', ['stop', dir]],
    ['scan', ['scan', dir]],
    ['publish', ['publish', dir, '--context', context, '--digest', 'a'.repeat(64)]],
    ['watch-gate', ['watch-gate', '7', '--repo', 'octo/repo', '--once']],
  ];

  it.each(refused)('refuses %s unless OMC_ENABLE_VERIFY_PR is 1, and does nothing', async (_name, args) => {
    for (const value of [undefined, '', '0', 'true', 'yes']) {
      if (value === undefined) delete process.env[VERIFY_PR_ENABLE_VARIABLE];
      else process.env[VERIFY_PR_ENABLE_VARIABLE] = value;
      errors = [];
      expect(await run(args)).toBe(1);
      expect(errors.join('\n')).toMatch(/verify-pr is off: set OMC_ENABLE_VERIFY_PR=1/);
    }
    expect(readGhCalls(binDir)).toEqual([]);
    expect(readDockerCalls(binDir)).toEqual([]);
    expect(loadWatchState(stateDir, 7)).toBeUndefined();
  });
});

describe('omc verify-pr watch-gate flags', () => {
  it('--start registers a round, prints its sequence number and stores it', async () => {
    expect(await run(['watch-gate', '7', '--repo', 'octo/repo', '--start'])).toBe(0);
    expect(logs).toEqual(['round 1']);
    expect(loadWatchState(stateDir, 7)?.seq).toBe(1);
    expect(await run(['watch-gate', '7', '--repo', 'octo/repo', '--start'])).toBe(0);
    expect(logs).toEqual(['round 1', 'round 2']);
  });

  it('--complete marks the named in-flight head verified', async () => {
    registerRound(stateDir, 7, A);
    expect(await run(['watch-gate', '7', '--repo', 'octo/repo', '--complete', A])).toBe(0);
    expect(loadWatchState(stateDir, 7)).toMatchObject({ inFlightHeads: [], verifiedHeads: [A] });
  });

  it('--complete refuses a head that is not in flight, and changes nothing', async () => {
    registerRound(stateDir, 7, A);
    await expect(run(['watch-gate', '7', '--repo', 'octo/repo', '--complete', B])).rejects.toThrow(/is not in flight/);
    expect(loadWatchState(stateDir, 7)).toMatchObject({ inFlightHeads: [A], verifiedHeads: [] });
  });

  it('--release gives the in-flight heads back and keeps the verified ones', async () => {
    registerRound(stateDir, 7, B);
    completeHead(stateDir, 7, B);
    registerRound(stateDir, 7, A);
    expect(await run(['watch-gate', '7', '--repo', 'octo/repo', '--release'])).toBe(0);
    expect(loadWatchState(stateDir, 7)).toMatchObject({ inFlightHeads: [], verifiedHeads: [B] });
  });

  it('--release with --reset-cursor forgets the verified heads too', async () => {
    registerRound(stateDir, 7, B);
    completeHead(stateDir, 7, B);
    registerRound(stateDir, 7, A);
    expect(await run(['watch-gate', '7', '--repo', 'octo/repo', '--release', '--reset-cursor'])).toBe(0);
    expect(loadWatchState(stateDir, 7)).toMatchObject({ inFlightHeads: [], verifiedHeads: [] });
  });

  it('--restart clears the in-flight and deferred heads and keeps the verified ones', async () => {
    registerRound(stateDir, 7, B);
    completeHead(stateDir, 7, B);
    registerRound(stateDir, 7, A);
    expect(pollWatchGate(stateDir, 7, { state: 'OPEN', headRefOid: C })).toBeUndefined();
    expect(loadWatchState(stateDir, 7)).toMatchObject({ inFlightHeads: [A], deferredHeads: [C] });
    expect(await run(['watch-gate', '7', '--repo', 'octo/repo', '--restart'])).toBe(0);
    expect(loadWatchState(stateDir, 7)).toMatchObject({ inFlightHeads: [], deferredHeads: [], verifiedHeads: [B] });
  });

  it('without a state flag, --once polls the PR through gh and prints the resync line', async () => {
    setGhRules(binDir, [{ match: 'pr view', stdout: JSON.stringify({ state: 'OPEN', headRefOid: A }) }]);
    expect(await run(['watch-gate', '7', '--repo', 'octo/repo', '--once'])).toBe(0);
    expect(logs).toEqual([`resync ${A}`]);
    expect(loadWatchState(stateDir, 7)).toMatchObject({ inFlightHeads: [A] });
  });
});
