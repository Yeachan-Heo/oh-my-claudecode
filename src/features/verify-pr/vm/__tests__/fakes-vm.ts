/**
 * Test double for the VMM: a `firecracker` executable that records the environment it was started with and its
 * socket base, then runs the real guest client (`scripts/verify-pr-vm-guest.py run`) against the host channel named
 * in its config file. No VM is started; the guest client is the only code under test on the guest side.
 * Mode `silent` exits before any guest connects; mode `hang` never starts a guest and never exits.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FIRECRACKER_SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const dir = __dirname;
fs.writeFileSync(path.join(dir, 'firecracker-env.json'), JSON.stringify(Object.keys(process.env).sort()));
const args = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(args[args.indexOf('--config-file') + 1], 'utf8'));
const guest = JSON.parse(fs.readFileSync(path.join(dir, 'fake-guest.json'), 'utf8'));
const uds = config.vsock.uds_path;
fs.writeFileSync(path.join(dir, 'vmm-run.json'), JSON.stringify({ pid: process.pid, uds: uds, kernel: config['boot-source'].kernel_image_path, rootfs: config.drives[0].path_on_host }));
function boot() {
  // Each boot gets a fresh work directory, as the guest's tmpfs does; the guest refuses a directory it did not create.
  const work = guest.work + '-' + require('crypto').randomBytes(4).toString('hex');
  const child = cp.spawn('python3', [guest.script, 'run', '--input', 'unix:' + uds + '_5000', '--output', 'unix:' + uds + '_5001', '--work', work], { stdio: ['ignore', 'ignore', 'inherit'] });
  child.on('exit', (code) => process.exit(code === null ? 1 : code));
}
if (guest.mode === 'hang') setInterval(() => {}, 1000);
else if (guest.mode === 'silent') process.exit(0);
else boot();
`;

/** Writes the fake `firecracker` executable into `binDir`. */
export function installFakeVmm(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  const file = join(binDir, 'firecracker');
  writeFileSync(file, FIRECRACKER_SCRIPT);
  chmodSync(file, 0o755);
}

/** Tells the fake VMM which guest client to run, where the guest work directory is, and how the VMM misbehaves. */
export function setFakeGuest(binDir: string, guest: { script: string; work: string; mode?: 'hang' | 'silent' }): void {
  writeFileSync(join(binDir, 'fake-guest.json'), JSON.stringify(guest));
}

/** The environment variable names the fake VMM saw at start; undefined when it was never started. */
export function readFakeVmmEnv(binDir: string): string[] | undefined {
  try {
    return JSON.parse(readFileSync(join(binDir, 'firecracker-env.json'), 'utf8')) as string[];
  } catch {
    return undefined;
  }
}

/**
 * Runs `body` with a detached working tree of the repository this test runs in, at `dir`. The tree is removed afterwards,
 * so the repository keeps no trace of it. VM inputs placed there must be refused as writable by the PR code.
 */
export async function withWorktree(dir: string, body: () => Promise<void>): Promise<void> {
  execFileSync('git', ['worktree', 'add', '--detach', '-q', dir, 'HEAD'], { stdio: 'ignore' });
  let failure: unknown;
  try {
    await body();
  } catch (error) {
    failure = error;
  }
  const removed = spawnSync('git', ['worktree', 'remove', '--force', dir], { stdio: 'ignore' });
  if (removed.status !== 0) throw new Error(`git worktree remove --force ${dir} failed with status ${removed.status}; the test worktree is left in the repository`);
  if (failure !== undefined) throw failure;
}

/** The pid of the fake VMM, the socket base it was given, and the kernel and rootfs paths in its config; undefined when it was never started. */
export function readFakeVmmRun(binDir: string): { pid: number; uds: string; kernel: string; rootfs: string } | undefined {
  try {
    return JSON.parse(readFileSync(join(binDir, 'vmm-run.json'), 'utf8')) as { pid: number; uds: string; kernel: string; rootfs: string };
  } catch {
    return undefined;
  }
}
