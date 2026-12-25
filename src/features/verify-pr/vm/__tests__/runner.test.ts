import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeTools, makeOrigin, prependPath, prViewJson, setGhRules, type GitOrigin } from '../../__tests__/fakes.js';
import { prepareRound, type PrepareContext } from '../../prepare.js';
import { parseVmConfig, type VmConfig } from '../plan.js';
import { assertOutsideWritableTrees, runVmRound } from '../runner.js';
import { installFakeVmm, readFakeVmmEnv, readFakeVmmRun, setFakeGuest, withWorktree } from './fakes-vm.js';

const GUEST = fileURLToPath(new URL('../../../../../scripts/verify-pr-vm-guest.py', import.meta.url));
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

/** Head adds head.txt, so the scenario can tell the two checkouts apart and exit differently. */
const SCENARIO = [
  'echo "scenario in $(basename "$PWD")"',
  'if [ -f head.txt ]; then echo has-head; exit 3; fi',
  'echo base-only',
  'exit 0',
  '',
].join('\n');

/** Polls until the process is gone: a killed child is reaped a moment after the kill. */
async function gone(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

describe.skipIf(!HAS_PYTHON)('verify-pr VM runner (fake firecracker, real guest client)', () => {
  let root: string;
  let binDir: string;
  let origin: GitOrigin;
  let restorePath: () => void;
  let context: PrepareContext;
  let roundDir: string;
  let scenarioPath: string;

  beforeEach(() => {
    // Short root under /tmp: the VMM sockets live beside it and UDS paths are length-limited.
    root = mkdtempSync('/tmp/verify-vm-run-');
    binDir = join(root, 'bin');
    installFakeTools(binDir, join(root, 'home'));
    installFakeVmm(binDir);
    origin = makeOrigin(root);
    restorePath = prependPath(binDir);
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin) },
      { match: 'api user', stdout: 'carol\n' },
      { match: 'collaborators/carol/permission', stdout: '{"permission":"write"}\n' },
      { match: 'issues/7/comments', stdout: '11\n' },
    ]);
    writeFileSync(join(root, 'vmlinux'), 'kernel');
    writeFileSync(join(root, 'rootfs.ext4'), 'rootfs');
    scenarioPath = join(root, 'scenario.sh');
    writeFileSync(scenarioPath, SCENARIO);
    setFakeGuest(binDir, { script: GUEST, work: join(root, 'guest') });
    const prepared = prepareRound({
      pr: 7,
      repo: 'octo/repo',
      execution: 'microvm',
      trustPrHead: true,
      contextOut: join(root, 'context.json'),
      cloneUrl: origin.url,
      omcRoot: join(root, 'omc'),
      cacheRoot: join(root, 'cache'),
    });
    context = prepared.context;
    roundDir = prepared.roundDir;
  });

  afterEach(() => {
    restorePath();
    rmSync(root, { recursive: true, force: true });
  });

  const config = (extra: Record<string, unknown> = {}): VmConfig => parseVmConfig(JSON.stringify({
    vmm: 'firecracker',
    kernel: join(root, 'vmlinux'),
    rootfs: join(root, 'rootfs.ext4'),
    timeoutSec: 120,
    ...extra,
  }));

  it('runs the scenario in head and base and writes the logs of exec 1 into the round', async () => {
    const result = await runVmRound({ roundDir, context, config: config(), scriptPath: scenarioPath });
    expect(result.headExit).toBe(3);
    expect(result.baseExit).toBe(0);
    expect(result.logs).toEqual({ head: 'logs/exec-1-head.log', base: 'logs/exec-1-base.log' });
    const head = readFileSync(join(roundDir, result.logs.head), 'utf8');
    const base = readFileSync(join(roundDir, result.logs.base), 'utf8');
    expect(head).toContain('has-head');
    expect(head).toContain('exit 3');
    expect(head).toContain(`manifest-sha256: ${result.manifestSha256}`);
    expect(base).toContain('base-only');
    expect(base).not.toContain('has-head');
    expect(base).toContain('exit 0');
  });

  it('numbers the logs per exec and never overwrites an earlier exec', async () => {
    const first = await runVmRound({ roundDir, context, config: config(), scriptPath: scenarioPath });
    const firstHead = readFileSync(join(roundDir, first.logs.head), 'utf8');
    const second = await runVmRound({ roundDir, context, config: config(), scriptPath: scenarioPath });
    expect(second.logs.head).toBe('logs/exec-2-head.log');
    expect(readFileSync(join(roundDir, first.logs.head), 'utf8')).toBe(firstHead);
  });

  it('starts the VMM with PATH as the only environment variable', async () => {
    await runVmRound({ roundDir, context, config: config(), scriptPath: scenarioPath });
    expect(readFakeVmmEnv(binDir)).toEqual(['PATH']);
  });

  it('refuses a manifest digest pin that does not match before the VMM is started', async () => {
    await expect(runVmRound({ roundDir, context, config: config({ manifestSha256: 'f'.repeat(64) }), scriptPath: scenarioPath }))
      .rejects.toThrow(/does not match manifestSha256/);
    expect(readFakeVmmEnv(binDir)).toBeUndefined();
  });

  it('a fixed entropyHex pins its manifest digest on a rerun, and another entropy under that pin is refused', async () => {
    const fixed = 'a'.repeat(64);
    const first = await runVmRound({ roundDir, context, config: config({ entropyHex: fixed }), scriptPath: scenarioPath });
    const again = await runVmRound({ roundDir, context, config: config({ entropyHex: fixed, manifestSha256: first.manifestSha256 }), scriptPath: scenarioPath });
    expect(again.headExit).toBe(3);
    await expect(runVmRound({ roundDir, context, config: config({ entropyHex: 'b'.repeat(64), manifestSha256: first.manifestSha256 }), scriptPath: scenarioPath }))
      .rejects.toThrow(/does not match manifestSha256/);
  });

  it('refuses a kernel whose real path lies in the round, which the PR code can write', async () => {
    writeFileSync(join(roundDir, 'vmlinux'), 'kernel');
    await expect(runVmRound({ roundDir, context, config: config({ kernel: join(roundDir, 'vmlinux') }), scriptPath: scenarioPath }))
      .rejects.toThrow(/VM kernel lies in/);
    expect(existsSync(join(binDir, 'firecracker-env.json'))).toBe(false);
  });

  it('finds the VMM only in absolute PATH entries, so a relative entry that holds it is refused', async () => {
    const saved = process.env.PATH;
    process.env.PATH = relative(process.cwd(), binDir);
    try {
      await expect(runVmRound({ roundDir, context, config: config(), scriptPath: scenarioPath })).rejects.toThrow(/absolute PATH entry/);
    } finally {
      process.env.PATH = saved;
    }
    expect(existsSync(join(binDir, 'firecracker-env.json'))).toBe(false);
  });

  it('refuses a round whose approval is not the microvm mode', async () => {
    const host = { ...context, executionApproval: { ...context.executionApproval, mode: 'host' as const } };
    await expect(runVmRound({ roundDir, context: host, config: config(), scriptPath: scenarioPath })).rejects.toThrow(/not a microvm round/);
    expect(existsSync(join(binDir, 'firecracker-env.json'))).toBe(false);
  });

  it('fetches a base commit that landed after the cache was made', async () => {
    // main moves on after prepareRound made the cache; the round is for the new base commit.
    execFileSync('git', ['-C', origin.url, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'main moves on']);
    const newBase = execFileSync('git', ['-C', origin.url, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const result = await runVmRound({ roundDir, context: { ...context, baseSha: newBase }, config: config(), scriptPath: scenarioPath });
    expect(result.baseExit).toBe(0);
  });

  it('fetches a base commit that is not a descendant of the one an earlier round fetched into the cache', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-C', origin.url, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trim();
    git('commit', '-q', '--allow-empty', '-m', 'main moves on');
    const firstBase = git('rev-parse', 'HEAD');
    await runVmRound({ roundDir, context: { ...context, baseSha: firstBase }, config: config(), scriptPath: scenarioPath });
    const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated base');
    git('update-ref', 'refs/heads/unrelated', unrelated);
    const result = await runVmRound({ roundDir, context: { ...context, baseSha: unrelated }, config: config(), scriptPath: scenarioPath });
    expect(result.baseExit).toBe(0);
  });

  it('kills a scenario that runs past timeoutSec: exit 124 with a timeout line, and base still runs', async () => {
    const slowPath = join(root, 'slow.sh');
    writeFileSync(slowPath, 'sleep 30\n');
    const result = await runVmRound({ roundDir, context, config: config({ timeoutSec: 1 }), scriptPath: slowPath });
    expect(result.headExit).toBe(124);
    expect(result.baseExit).toBe(124);
    expect(readFileSync(join(roundDir, result.logs.head), 'utf8')).toContain('timed out after 1s');
  });

  it('kills what a scenario leaves running, so a background child writes nothing into the run', async () => {
    const marker = join(root, 'late-marker');
    const latePath = join(root, 'late.sh');
    writeFileSync(latePath, `(sleep 1; echo late > '${marker}') &\necho started\n`);
    const result = await runVmRound({ roundDir, context, config: config(), scriptPath: latePath });
    expect(result.headExit).toBe(0);
    expect(readFileSync(join(roundDir, result.logs.head), 'utf8')).toContain('started');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects a round past its deadline, kills the VMM and removes its work directory', async () => {
    setFakeGuest(binDir, { script: GUEST, work: join(root, 'guest'), mode: 'hang' });
    await expect(runVmRound({ roundDir, context, config: config(), scriptPath: scenarioPath, deadlineMs: 500 }))
      .rejects.toThrow(/VM round timed out after 0.5s/);
    const run = readFakeVmmRun(binDir);
    expect(run).toBeDefined();
    expect(await gone(run!.pid)).toBe(true);
    expect(existsSync(dirname(run!.uds))).toBe(false);
  });

  it('refuses a VMM that exits before the guest returns its logs, and removes its work directory', async () => {
    setFakeGuest(binDir, { script: GUEST, work: join(root, 'guest'), mode: 'silent' });
    await expect(runVmRound({ roundDir, context, config: config(), scriptPath: scenarioPath }))
      .rejects.toThrow(/the VMM exited before the guest returned its logs/);
    const run = readFakeVmmRun(binDir);
    expect(run).toBeDefined();
    expect(existsSync(dirname(run!.uds))).toBe(false);
  });

  it('gives head and base separate homes, so base does not read what head left', async () => {
    const homePath = join(root, 'home-check.sh');
    writeFileSync(homePath, [
      'if [ -f "$HOME/left-by-head" ]; then echo "base sees head state"; exit 5; fi',
      'echo state > "$HOME/left-by-head"',
      'echo "home is $HOME"',
      '',
    ].join('\n'));
    const result = await runVmRound({ roundDir, context, config: config(), scriptPath: homePath });
    expect(result.headExit).toBe(0);
    expect(result.baseExit).toBe(0);
    expect(readFileSync(join(roundDir, result.logs.base), 'utf8')).not.toContain('base sees head state');
  });

  it('refuses a head run that creates the base directory, because base is checked out only after head has finished', async () => {
    const plantPath = join(root, 'plant.sh');
    writeFileSync(plantPath, 'mkdir ../base\n');
    await expect(runVmRound({ roundDir, context, config: config(), scriptPath: plantPath }))
      .rejects.toThrow(/the VMM exited before the guest returned its logs/);
  });

  it('returns the tail of a log past 4 MiB, with a first line that says it was cut', async () => {
    const bigPath = join(root, 'big.sh');
    writeFileSync(bigPath, `head -c 5242880 /dev/zero | tr '\\0' a\necho SUMMARY-LAST\n`);
    const result = await runVmRound({ roundDir, context, config: config(), scriptPath: bigPath });
    expect(result.headExit).toBe(0);
    const head = readFileSync(join(roundDir, result.logs.head), 'utf8');
    expect(head).toContain('[log truncated');
    expect(head).toContain('SUMMARY-LAST');
    expect(head).toContain('exit 0');
  });

  it('keeps the manifest digest of a fixed entropy across rounds, so a pinned digest holds', async () => {
    const fixed = config({ entropyHex: 'e'.repeat(64) });
    const first = await runVmRound({ roundDir, context, config: fixed, scriptPath: scenarioPath });
    // Beside this round, in the rounds directory: the guard counts that directory as one the PR code can write, so the VMM in root/bin stays outside it.
    const otherRound = join(dirname(roundDir), 'pr7-verify-other-round');
    cpSync(roundDir, otherRound, { recursive: true });
    const second = await runVmRound({ roundDir: otherRound, context, config: { ...fixed, manifestSha256: first.manifestSha256 }, scriptPath: scenarioPath });
    expect(second.manifestSha256).toBe(first.manifestSha256);
  });

  it('refuses a kernel or rootfs in another working tree of the repository, also when reached through a symlink', async () => {
    const wt = join(root, 'wt-other');
    await withWorktree(wt, async () => {
      writeFileSync(join(wt, 'vmlinux'), 'kernel');
      writeFileSync(join(wt, 'rootfs.ext4'), 'rootfs');
      await expect(runVmRound({ roundDir, context, config: config({ kernel: join(wt, 'vmlinux') }), scriptPath: scenarioPath }))
        .rejects.toThrow(/VM kernel lies in/);
      await expect(runVmRound({ roundDir, context, config: config({ rootfs: join(wt, 'rootfs.ext4') }), scriptPath: scenarioPath }))
        .rejects.toThrow(/VM rootfs lies in/);
      symlinkSync(join(wt, 'vmlinux'), join(root, 'kernel-link'));
      await expect(runVmRound({ roundDir, context, config: config({ kernel: join(root, 'kernel-link') }), scriptPath: scenarioPath }))
        .rejects.toThrow(/VM kernel lies in/);
    });
    expect(readFakeVmmEnv(binDir)).toBeUndefined();
  });

  it('refuses a kernel or rootfs in the clone of another round, which sits beside this one', async () => {
    const otherClone = join(dirname(roundDir), 'pr7-other', 'clone');
    mkdirSync(otherClone, { recursive: true });
    writeFileSync(join(otherClone, 'vmlinux'), 'kernel');
    writeFileSync(join(otherClone, 'rootfs.ext4'), 'rootfs');
    await expect(runVmRound({ roundDir, context, config: config({ kernel: join(otherClone, 'vmlinux') }), scriptPath: scenarioPath }))
      .rejects.toThrow(/VM kernel lies in/);
    await expect(runVmRound({ roundDir, context, config: config({ rootfs: join(otherClone, 'rootfs.ext4') }), scriptPath: scenarioPath }))
      .rejects.toThrow(/VM rootfs lies in/);
    expect(readFakeVmmEnv(binDir)).toBeUndefined();
  });

  it('refuses a VMM binary that lies in a working tree of the repository, so the PR code cannot swap it', async () => {
    const wt = join(root, 'wt-vmm');
    await withWorktree(wt, async () => {
      installFakeVmm(join(wt, 'bin'));
      const restoreWt = prependPath(join(wt, 'bin'));
      try {
        await expect(runVmRound({ roundDir, context, config: config(), scriptPath: scenarioPath })).rejects.toThrow(/VM VMM lies in/);
      } finally {
        restoreWt();
      }
    });
    expect(readFakeVmmEnv(binDir)).toBeUndefined();
  });

  it('starts the VMM with the real paths of the kernel and rootfs, also when they are reached through symlinks', async () => {
    symlinkSync(join(root, 'vmlinux'), join(root, 'kernel-link'));
    symlinkSync(join(root, 'rootfs.ext4'), join(root, 'rootfs-link'));
    const result = await runVmRound({ roundDir, context, config: config({ kernel: join(root, 'kernel-link'), rootfs: join(root, 'rootfs-link') }), scriptPath: scenarioPath });
    expect(result.headExit).toBe(3);
    const run = readFakeVmmRun(binDir);
    expect(run?.kernel).toBe(realpathSync(join(root, 'vmlinux')));
    expect(run?.rootfs).toBe(realpathSync(join(root, 'rootfs.ext4')));
  });

  /** Puts a `git` running `body` first on PATH for one check; returns the restore function. */
  const fakeGit = (body: string): (() => void) => {
    const dir = join(root, 'fake-git');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'git'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return prependPath(dir);
  };

  it('skips git only when it reports no repository; any other git failure stops the check with its reason', () => {
    const file = join(root, 'vmlinux');
    const restoreNoRepo = fakeGit('echo "fatal: not a git repository (or any of the parent directories): .git" >&2\nexit 128');
    try {
      expect(() => assertOutsideWritableTrees('VMM', file, roundDir)).not.toThrow();
    } finally {
      restoreNoRepo();
    }
    const restoreBroken = fakeGit('echo "fatal: detected dubious ownership in repository" >&2\nexit 128');
    try {
      expect(() => assertOutsideWritableTrees('VMM', file, roundDir)).toThrow(/dubious ownership/);
    } finally {
      restoreBroken();
    }
  });

  it('counts the top level of the repository as a working tree, so a VMM there is refused', () => {
    const top = join(root, 'top-tree');
    mkdirSync(top);
    writeFileSync(join(top, 'vmm.bin'), 'x');
    const restore = fakeGit(`case "$*" in *--show-toplevel*) echo "${top}" ;; esac`);
    try {
      expect(() => assertOutsideWritableTrees('VMM', join(top, 'vmm.bin'), roundDir)).toThrow(/VM VMM lies in/);
    } finally {
      restore();
    }
  });
});
