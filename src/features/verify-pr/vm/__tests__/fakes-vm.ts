/**
 * Test double for the VMM: a `firecracker` executable that records the environment it was started with, then runs
 * the real guest client (`scripts/verify-pr-vm-guest.py run`) against the host channel named in its config file.
 * No VM is started; the guest client is the only code under test on the guest side.
 */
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
// Each boot gets a fresh work directory, as the guest's tmpfs does; the guest refuses a directory it did not create.
const work = guest.work + '-' + require('crypto').randomBytes(4).toString('hex');
const child = cp.spawn('python3', [guest.script, 'run', '--input', 'unix:' + uds + '_5000', '--output', 'unix:' + uds + '_5001', '--work', work, '--timeout', '60'], { stdio: ['ignore', 'ignore', 'inherit'] });
child.on('exit', (code) => process.exit(code === null ? 1 : code));
`;

/** Writes the fake `firecracker` executable into `binDir`. */
export function installFakeVmm(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  const file = join(binDir, 'firecracker');
  writeFileSync(file, FIRECRACKER_SCRIPT);
  chmodSync(file, 0o755);
}

/** Tells the fake VMM which guest client to run and where the guest work directory is. */
export function setFakeGuest(binDir: string, guest: { script: string; work: string }): void {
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
