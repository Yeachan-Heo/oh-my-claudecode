import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeTools, makeOrigin, prependPath, prViewJson, setGhRules, type GitOrigin } from '../../__tests__/fakes.js';
import { prepareRound, type PrepareContext } from '../../prepare.js';
import { parseVmConfig, type VmConfig } from '../plan.js';
import { runVmRound } from '../runner.js';
import { installFakeVmm, readFakeVmmEnv, setFakeGuest } from './fakes-vm.js';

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
      execution: 'vm',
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

  it('runs the scenario in head and base and writes head.log and base.log into the round', async () => {
    const result = await runVmRound({ roundDir, context, config: config(), scriptPath: scenarioPath });
    expect(result.headExit).toBe(3);
    expect(result.baseExit).toBe(0);
    const head = readFileSync(join(roundDir, 'logs', 'head.log'), 'utf8');
    const base = readFileSync(join(roundDir, 'logs', 'base.log'), 'utf8');
    expect(head).toContain('has-head');
    expect(head).toContain('exit 3');
    expect(base).toContain('base-only');
    expect(base).not.toContain('has-head');
    expect(base).toContain('exit 0');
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

  it('refuses a round whose approval is not the vm mode', async () => {
    const host = { ...context, executionApproval: { ...context.executionApproval, mode: 'host' as const } };
    await expect(runVmRound({ roundDir, context: host, config: config(), scriptPath: scenarioPath })).rejects.toThrow(/not a vm round/);
    expect(existsSync(join(binDir, 'firecracker-env.json'))).toBe(false);
  });
});
