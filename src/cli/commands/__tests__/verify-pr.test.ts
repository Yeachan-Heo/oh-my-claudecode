import { Command } from 'commander';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { watchStateDir } from '../../../features/verify-pr/prepare.js';
import { completeHead, loadWatchState, pollWatchGate, registerRound } from '../../../features/verify-pr/watch.js';
import { installFakeTools, makeOrigin, prependPath, prViewJson, readDockerCalls, readGhCalls, setGhRules } from '../../../features/verify-pr/__tests__/fakes.js';
import { readLedger } from '../../../features/verification-ledger/ledger.js';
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
let savedOmcHome: string | undefined;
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
  // Consent lives in the global OMC state directory, so the test points it under its own root.
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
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
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitSignal(code ?? 0);
  }) as never);
});

afterEach(() => {
  restorePath();
  if (savedSwitch === undefined) delete process.env[VERIFY_PR_ENABLE_VARIABLE];
  else process.env[VERIFY_PR_ENABLE_VARIABLE] = savedSwitch;
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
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
    ['exec', ['exec', dir, '--', 'node', '-e', 'process.exit(0)']],
    ['stop', ['stop', dir]],
    ['scan', ['scan', dir, '--context', context]],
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

/** Points prepare's clone of octo/repo at the local origin, with HOME under the test root. Returns the function that restores HOME. */
function redirectClone(origin: { url: string }): () => void {
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.gitconfig'), `[url "${origin.url}"]\n\tinsteadOf = https://github.com/octo/repo.git\n`);
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  return () => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  };
}

describe('omc verify-pr host round through the command tree (fake gh)', () => {
  it('prepares a host round with --trust-pr-head, runs its command, scans and stops it, with no docker call', async () => {
    const origin = makeOrigin(root);
    const restoreHome = redirectClone(origin);
    try {
      setGhRules(binDir, [
        { match: 'pr view', stdout: prViewJson(origin) },
        { match: 'api user', stdout: 'alice\n' },
        { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
        { match: 'issues/7/comments', stdout: '11\n' },
      ]);
      const contextPath = join(root, 'context.json');
      expect(await run(['prepare', '7', '--repo', 'octo/repo', '--execution', 'host', '--trust-pr-head', '--context-out', contextPath])).toBe(0);
      const roundDir = logs.find((line) => line.startsWith('round: '))?.slice('round: '.length) ?? '';
      expect(roundDir).not.toBe('');
      expect(await run(['exec', roundDir, '--', 'node', '-e', 'process.exit(0)'])).toBe(0);
      expect(logs).toContain('log: logs/exec-1.log exit 0');
      expect(await run(['scan', roundDir, '--context', contextPath])).toBe(0);
      expect(await run(['stop', roundDir])).toBe(0);
      expect(readDockerCalls(binDir)).toEqual([]);
    } finally {
      restoreHome();
    }
  });

  it('scan passes secret-like text in logs/ with a warning, and refuses the same text outside logs/', async () => {
    const origin = makeOrigin(root);
    const restoreHome = redirectClone(origin);
    try {
      setGhRules(binDir, [
        { match: 'pr view', stdout: prViewJson(origin) },
        { match: 'api user', stdout: 'alice\n' },
        { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
        { match: 'issues/7/comments', stdout: '11\n' },
      ]);
      const contextPath = join(root, 'context.json');
      expect(await run(['prepare', '7', '--repo', 'octo/repo', '--execution', 'host', '--trust-pr-head', '--context-out', contextPath])).toBe(0);
      const roundDir = logs.find((line) => line.startsWith('round: '))?.slice('round: '.length) ?? '';
      expect(roundDir).not.toBe('');
      // The command's output is written to logs/, where a secret-like token is only a warning.
      expect(await run(['exec', roundDir, '--', 'node', '-e', "process.stdout.write('token sk-ant-abcdef1234567890XYZ leaked')"])).toBe(0);
      logs = [];
      expect(await run(['scan', roundDir, '--context', contextPath])).toBe(0);
      expect(logs).toEqual([`warning: secret-like text in ${join('logs', 'exec-1.log')}; logs are not posted`]);

      writeFileSync(join(roundDir, 'report.md'), 'token sk-ant-abcdef1234567890XYZ leaked\n');
      logs = [];
      expect(await run(['scan', roundDir, '--context', contextPath])).toBe(1);
      expect(logs).toEqual([
        'secret-like text in report.md',
        `warning: secret-like text in ${join('logs', 'exec-1.log')}; logs are not posted`,
      ]);
    } finally {
      restoreHome();
    }
  });
});

describe('omc verify-pr round through the command tree (container, fake docker and gh)', () => {
  it('prepares, starts, runs the commands, checks, publishes and records the ledger row', async () => {
    const origin = makeOrigin(root);
    // prepare clones https://github.com/octo/repo.git; a git URL rewrite in the fake HOME points that URL at the local origin,
    // and HOME moves the repository cache under the test root too.
    const restoreHome = redirectClone(origin);
    try {
      setGhRules(binDir, [
        { match: 'pr view', stdout: prViewJson(origin) },
        { match: 'issues/7/comments', stdout: '11\n' },
        { match: 'pr comment', stdout: '' },
      ]);
      const contextPath = join(root, 'context.json');
      const ledgerPath = join(root, 'ledger.tsv');
      const printed = (prefix: string): string => logs.find((line) => line.startsWith(prefix))?.slice(prefix.length) ?? '';

      expect(await run(['prepare', '7', '--repo', 'octo/repo', '--execution', 'container', '--context-out', contextPath])).toBe(0);
      const roundDir = printed('round: ');
      const digest = printed('digest: ');
      expect(roundDir).not.toBe('');
      expect(digest).toMatch(/^[0-9a-f]{64}$/);

      expect(await run(['start', '--context', contextPath])).toBe(0);
      expect(await run(['exec', roundDir, '--', 'node', '-e', 'process.exit(1)'])).toBe(1);
      expect(logs).toContain('log: logs/exec-1.log exit 1');
      // --timeout reaches the container command: a 5 s sleep under a 1 s limit ends with 124.
      expect(await run(['exec', roundDir, '--timeout', '1', '--', 'node', '-e', 'setTimeout(() => {}, 5000)'])).toBe(124);
      expect(readFileSync(join(roundDir, 'logs', 'exec-2.log'), 'utf8')).toContain('exit 124');

      writeFileSync(join(roundDir, 'verdict.txt'), 'merge-ready\n');
      writeFileSync(
        join(roundDir, 'report.md'),
        `PR 7 round 1 verification — **Verdict: merge-ready** — 1/1 scripted assertions passed, 0 failed. Verified head: \`${origin.headSha}\`\n`,
      );
      writeFileSync(join(roundDir, 'assertions.json'), JSON.stringify({ pass: 1, fail: 0, total: 1 }));
      expect(await run(['scan', roundDir, '--context', contextPath])).toBe(0);
      expect(await run(['check', roundDir, '--context', contextPath, '--context-sha256', digest])).toBe(0);
      expect(logs.join('\n')).toContain('check: ok');

      expect(await run(['publish', roundDir, '--context', contextPath, '--digest', digest, '--ledger', ledgerPath])).toBe(0);
      expect(logs.join('\n')).toContain('published: merge-ready');
      expect(await readLedger(ledgerPath)).toMatchObject([{ kind: 'verify-pr', ref: '7', verdict: 'unit-test-verified', sha: origin.headSha }]);
      expect(await run(['stop', roundDir])).toBe(0);
    } finally {
      restoreHome();
    }
  });
});
