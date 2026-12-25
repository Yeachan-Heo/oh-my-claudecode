import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { verifyPrCommand } from '../../../cli/commands/verify-pr.js';
import { checkRound } from '../check.js';
import { execInRound, stopRound, scanArtifacts, startContainer } from '../container.js';
import { prepareRound } from '../prepare.js';
import { publishRound } from '../publish.js';
import { readLedger } from '../../verification-ledger/ledger.js';
import { installFakeTools, makeOrigin, prependPath, prViewJson, readDockerCalls, setGhRules, type GitOrigin } from './fakes.js';
import { installFakeVmm, readFakeVmmEnv, setFakeGuest, withWorktree } from '../vm/__tests__/fakes-vm.js';

let root: string;
let binDir: string;
let origin: GitOrigin;
let restorePath: () => void;
let savedSwitch: string | undefined;

const GUEST = fileURLToPath(new URL('../../../../scripts/verify-pr-vm-guest.py', import.meta.url));
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

beforeEach(() => {
  root = mkdtempSync(join(homedir(), 'verify-e2e-'));
  binDir = join(root, 'bin');
  installFakeTools(binDir, join(root, 'home'));
  origin = makeOrigin(root);
  restorePath = prependPath(binDir);
  setGhRules(binDir, [
    { match: 'pr view', stdout: prViewJson(origin) },
    { match: 'issues/7/comments', stdout: '11\n' },
    { match: 'pr comment', stdout: '' },
  ]);
  savedSwitch = process.env.OMC_ENABLE_VERIFY_PR;
});

afterEach(() => {
  restorePath();
  if (savedSwitch === undefined) delete process.env.OMC_ENABLE_VERIFY_PR;
  else process.env.OMC_ENABLE_VERIFY_PR = savedSwitch;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('verify-pr exec --execution microvm', () => {
  const vmArgs = ['--execution', 'microvm', '--context', 'context.json', '--script', 'scenario.sh', '--config', 'vm.json'];

  /** Prepares a round with --trust-pr-head in the given mode, which writes its consent record and boundary.json. */
  function trustedRound(execution: 'host' | 'microvm'): { roundDir: string; contextOut: string } {
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin) },
      { match: 'api user', stdout: 'alice\n' },
      { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
      { match: 'issues/7/comments', stdout: '11\n' },
    ]);
    const contextOut = join(root, `context-${execution}.json`);
    const { roundDir } = prepareRound({
      pr: 7,
      repo: 'octo/repo',
      execution,
      trustPrHead: true,
      contextOut,
      cloneUrl: origin.url,
      omcRoot: join(root, 'omc'),
      cacheRoot: join(root, 'cache'),
    });
    return { roundDir, contextOut };
  }

  beforeEach(() => {
    process.env.OMC_ENABLE_VERIFY_PR = '1';
  });

  it('refuses a command: the VM runs the --script file in head and base', async () => {
    const program = new Command();
    verifyPrCommand(program);
    await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'exec', root, 'npm', 'test', ...vmArgs], { from: 'node' }))
      .rejects.toThrow('--execution microvm takes no command');
  });

  it('refuses a round that prepare gave no consent, before the config is read', async () => {
    const program = new Command();
    verifyPrCommand(program);
    await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'exec', root, ...vmArgs], { from: 'node' }))
      .rejects.toThrow('--execution microvm needs a round prepared with --execution microvm');
  });

  it('refuses a --timeout above the guest limit before any file is read', async () => {
    const program = new Command();
    verifyPrCommand(program);
    await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'exec', root, ...vmArgs, '--timeout', '5000'], { from: 'node' }))
      .rejects.toThrow('--timeout must be an integer from 1 to 3600 seconds');
  });

  it('refuses a host round even though it has a consent record', async () => {
    const { roundDir, contextOut } = trustedRound('host');
    const program = new Command();
    verifyPrCommand(program);
    await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'exec', roundDir, '--execution', 'microvm', '--context', contextOut, '--script', 'scenario.sh', '--config', 'vm.json'], { from: 'node' }))
      .rejects.toThrow('--execution microvm needs a round prepared with --execution microvm');
  });

  it('refuses a context.json that names another head than the consent of the microvm round', async () => {
    const { roundDir, contextOut } = trustedRound('microvm');
    const context = JSON.parse(readFileSync(contextOut, 'utf8')) as Record<string, unknown>;
    const forged = join(root, 'context-forged.json');
    writeFileSync(forged, JSON.stringify({ ...context, headSha: 'f'.repeat(40) }));
    const program = new Command();
    verifyPrCommand(program);
    await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'exec', roundDir, '--execution', 'microvm', '--context', forged, '--script', 'scenario.sh', '--config', 'vm.json'], { from: 'node' }))
      .rejects.toThrow('context.json does not match the consent prepare recorded for this round');
  });

  it('refuses a boundary.json that a PR rewrote in a microvm round', async () => {
    const { roundDir, contextOut } = trustedRound('microvm');
    writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify({ mode: 'microvm', planted: true }));
    const program = new Command();
    verifyPrCommand(program);
    await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'exec', roundDir, '--execution', 'microvm', '--context', contextOut, '--script', 'scenario.sh', '--config', 'vm.json'], { from: 'node' }))
      .rejects.toThrow('boundary.json does not match the approval prepare recorded');
  });

  it('refuses a config inside another working tree of the repository', async () => {
    const { roundDir, contextOut } = trustedRound('microvm');
    await withWorktree(join(root, 'wt-other'), async () => {
      const config = join(root, 'wt-other', 'vm.json');
      writeFileSync(config, JSON.stringify({ vmm: 'firecracker', kernel: join(root, 'vmlinux'), rootfs: join(root, 'rootfs.ext4'), timeoutSec: 120 }));
      const program = new Command();
      verifyPrCommand(program);
      await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'exec', roundDir, '--execution', 'microvm', '--context', contextOut, '--script', 'scenario.sh', '--config', config], { from: 'node' }))
        .rejects.toThrow('VM config lies in');
    });
  });

  it('refuses a config inside the clone of another round', async () => {
    const { roundDir, contextOut } = trustedRound('microvm');
    const otherClone = join(dirname(roundDir), 'pr7-other', 'clone');
    mkdirSync(otherClone, { recursive: true });
    const config = join(otherClone, 'vm.json');
    writeFileSync(config, '{}');
    const program = new Command();
    verifyPrCommand(program);
    await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'exec', roundDir, '--execution', 'microvm', '--context', contextOut, '--script', 'scenario.sh', '--config', config], { from: 'node' }))
      .rejects.toThrow('VM config lies in');
  });

  it.skipIf(!HAS_PYTHON)('runs a prepared microvm round through the CLI with a fake VMM and writes both logs', async () => {
    const { roundDir, contextOut } = trustedRound('microvm');
    writeFileSync(join(root, 'vmlinux'), 'kernel');
    writeFileSync(join(root, 'rootfs.ext4'), 'rootfs');
    const scenario = join(root, 'scenario.sh');
    writeFileSync(scenario, ['echo "scenario in $(basename "$PWD")"', 'if [ -f head.txt ]; then echo has-head; exit 3; fi', 'echo base-only', 'exit 0', ''].join('\n'));
    const config = join(root, 'vm.json');
    writeFileSync(config, JSON.stringify({ vmm: 'firecracker', kernel: join(root, 'vmlinux'), rootfs: join(root, 'rootfs.ext4'), timeoutSec: 120 }));
    installFakeVmm(binDir);
    setFakeGuest(binDir, { script: GUEST, work: join(root, 'guest') });
    const exits: number[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exits.push(code ?? 0);
      throw new Error(`exit ${code}`);
    }) as never);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });
    const program = new Command();
    verifyPrCommand(program);
    await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'exec', roundDir, '--execution', 'microvm', '--context', contextOut, '--script', scenario, '--config', config], { from: 'node' }))
      .rejects.toThrow('exit 0');
    expect(exits).toEqual([0]);
    expect(lines).toEqual(expect.arrayContaining(['log: logs/exec-1-head.log exit 3', 'log: logs/exec-1-base.log exit 0']));
    expect(readFileSync(join(roundDir, 'logs', 'exec-1-head.log'), 'utf8')).toContain('has-head');
    expect(readFileSync(join(roundDir, 'logs', 'exec-1-base.log'), 'utf8')).toContain('base-only');
    expect(readFakeVmmEnv(binDir)).toEqual(['PATH']);
  });
});

describe('verify-pr switch', () => {
  it('refuses every subcommand while OMC_ENABLE_VERIFY_PR is not 1', async () => {
    delete process.env.OMC_ENABLE_VERIFY_PR;
    const exits: number[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exits.push(code ?? 0);
      throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const program = new Command();
    verifyPrCommand(program);
    await expect(program.parseAsync(['node', 'omc', 'verify-pr', 'check', root, '--context', join(root, 'c.json'), '--context-sha256', 'x'], { from: 'node' })).rejects.toThrow('exit 1');
    expect(exits).toEqual([1]);
  });
});

describe('verify-pr end to end (container, fake docker and gh)', () => {
  it('prepares, runs A/B in the container, checks, publishes and records the ledger row', async () => {
    const contextOut = join(root, 'context.json');
    const ledgerPath = join(root, 'ledger.tsv');
    const prepared = prepareRound({
      pr: 7,
      repo: 'octo/repo',
      execution: 'container',
      contextOut,
      cloneUrl: origin.url,
      omcRoot: join(root, 'omc'),
      cacheRoot: join(root, 'cache'),
    });
    const { roundDir, context, digest } = prepared;
    expect(context.executionApproval.mode).toBe('container');

    startContainer({ context, runtime: 'docker', uid: 1000, gid: 1000 });
    const head = await execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(1)'] });
    const base = await execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] });
    expect(head.exitCode).toBe(1);
    expect(base.exitCode).toBe(0);

    writeFileSync(join(roundDir, 'verdict.txt'), 'merge-ready\n');
    writeFileSync(join(roundDir, 'report.md'), `PR 7 round 1 verification — **Verdict: merge-ready** — 1/1 scripted assertions passed, 0 failed. Verified head: \`${origin.headSha}\`\n`);
    writeFileSync(join(roundDir, 'assertions.json'), JSON.stringify({ pass: 1, fail: 0, total: 1 }));
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });

    expect(checkRound(roundDir, { contextPath: contextOut, contextSha256: digest }).code).toBe(0);
    expect(scanArtifacts(roundDir, context)).toEqual([]);

    const published = await publishRound({
      roundDir,
      pr: 7,
      repo: 'octo/repo',
      contextPath: contextOut,
      digest,
      ledgerPath,
      omcVersion: 'test-version',
      skillDigest: 'skill',
    });
    expect(published.code).toBe(0);
    const entries = await readLedger(ledgerPath);
    expect(entries).toMatchObject([{ kind: 'verify-pr', ref: '7', verdict: 'unit-test-verified', sha: origin.headSha }]);

    const gate = JSON.parse(readFileSync(join(roundDir, 'boundary-gate.json'), 'utf8')) as { name: string };
    stopRound(roundDir);
    expect(readDockerCalls(binDir).at(-1)?.args).toEqual(['rm', '-f', gate.name]);
    expect(readFileSync(join(roundDir, 'logs', head.logFile), 'utf8')).toContain('exit 1');
  });

  it('flags a secret written into an artifact of the round', () => {
    const contextOut = join(root, 'context.json');
    const { roundDir, context } = prepareRound({
      pr: 7,
      repo: 'octo/repo',
      execution: 'container',
      contextOut,
      cloneUrl: origin.url,
      omcRoot: join(root, 'omc'),
      cacheRoot: join(root, 'cache'),
    });
    writeFileSync(join(roundDir, 'report.md'), 'token sk-ant-abcdef1234567890XYZ leaked\n');
    expect(scanArtifacts(roundDir, context)).toEqual(['report.md']);
  });
});
