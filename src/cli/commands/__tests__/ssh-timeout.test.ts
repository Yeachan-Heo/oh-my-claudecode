/**
 * `omc ssh add --trust-host`: bounded subprocess timeout behavior and non-Error rejection diagnostics with fake
 * ssh-keyscan and ssh-keygen on PATH. HOME and OMC_HOME point at temporary directories.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { sshCommand } from '../ssh.js';

const posix = process.platform !== 'win32';

let root: string;
let repo: string;
let bin: string;
let savedEnv: Record<string, string | undefined>;
let savedCwd: string;
let logs: string[];
let errors: string[];

function installFake(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

function knownHostsPath(): string {
  return join(root, 'home', '.ssh', 'known_hosts');
}

function userRegistryPath(): string {
  return join(root, 'omc-home', 'ssh-hosts.json');
}

async function run(args: string[], confirm?: (question: string) => Promise<boolean>): Promise<void> {
  await sshCommand({ confirm }).parseAsync(args, { from: 'user' });
}

function isProcessRunning(pid: number): boolean {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const state = end >= 0 ? stat.slice(end + 2, end + 3) : '';
      return state !== '' && state !== 'Z';
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilTerminated(pid: number, timeoutMs = 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (!isProcessRunning(pid)) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  } while (Date.now() < deadline);
  return !isProcessRunning(pid);
}

function installDefaultFakes(): void {
  installFake(
    'ssh-keyscan',
    'printf "# example.com:22 SSH-2.0-fake\\nexample.com ssh-rsa AAAARSA\\nexample.com ssh-ed25519 AAAAFAKE\\n"',
  );
  installFake('ssh-keygen', `cat > "${join(root, 'keygen-input')}"\necho "256 SHA256:fakefingerprint example.com (ED25519)"`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-ssh-timeout-'));
  repo = join(root, 'repo');
  bin = join(root, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  savedEnv = { HOME: process.env.HOME, OMC_HOME: process.env.OMC_HOME, PATH: process.env.PATH };
  savedCwd = process.cwd();
  process.env.HOME = join(root, 'home');
  process.env.OMC_HOME = join(root, 'omc-home');
  process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
  process.chdir(repo);
  logs = [];
  errors = [];
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!posix)('omc ssh subprocess handling', () => {
  beforeEach(() => {
    installDefaultFakes();
  });

  it.each([
    ['string', 'plain failure', 'plain failure'],
    ['null', null, 'null'],
  ])('renders a %s confirm rejection and writes nothing', async (_label, rejection, expected) => {
    const confirm = vi.fn(async (): Promise<boolean> => {
      throw rejection;
    });
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(expected);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('terminates a hung ssh-keyscan at the command timeout and writes nothing', async () => {
    installFake('ssh-keyscan', `echo $$ > "${join(root, 'scan-timeout-pid')}"\nwhile :; do :; done`);
    const confirm = vi.fn(async () => true);
    const started = Date.now();
    await sshCommand({ confirm, commandTimeoutMs: 200 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ssh-keyscan failed');
    expect(errors.join('\n')).toContain('timed out after 200ms');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
    const pid = Number(readFileSync(join(root, 'scan-timeout-pid'), 'utf8').trim());
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('terminates a hung ssh-keygen at the command timeout and writes nothing', async () => {
    installFake('ssh-keygen', `echo $$ > "${join(root, 'keygen-timeout-pid')}"\nwhile :; do :; done`);
    const confirm = vi.fn(async () => true);
    await sshCommand({ confirm, commandTimeoutMs: 200 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ssh-keygen failed');
    expect(errors.join('\n')).toContain('timed out after 200ms');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
    const pid = Number(readFileSync(join(root, 'keygen-timeout-pid'), 'utf8').trim());
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('fails boundedly and kills a wrapper that ignores SIGTERM', async () => {
    installFake('ssh-keyscan', `trap '' TERM\necho $$ > "${join(root, 'ignore-term-pid')}"\nwhile :; do :; done`);
    const confirm = vi.fn(async () => true);
    const started = Date.now();
    await sshCommand({ confirm, commandTimeoutMs: 200 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ssh-keyscan failed');
    expect(errors.join('\n')).toContain('timed out after 200ms');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    const pid = Number(readFileSync(join(root, 'ignore-term-pid'), 'utf8').trim());
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('keeps group SIGKILL escalation after the wrapper exits on SIGTERM', async () => {
    await run(['add', 'existing', 'existing.example.com']);
    expect(process.exitCode).toBeUndefined();
    mkdirSync(join(root, 'home', '.ssh'), { recursive: true });
    writeFileSync(knownHostsPath(), 'other.example ssh-ed25519 OLDKEY\n');
    const bgPidFile = join(root, 'bg-pid');
    installFake(
      'ssh-keyscan',
      `(trap '' TERM; while :; do :; done) >/dev/null 2>&1 &\necho $! > "${bgPidFile}"\ntrap 'exit 0' TERM\nwhile :; do :; done`,
    );
    const confirm = vi.fn(async () => true);
    const started = Date.now();
    await sshCommand({ confirm, commandTimeoutMs: 200 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    const bgPid = Number(readFileSync(bgPidFile, 'utf8').trim());
    try {
      expect(process.exitCode).toBe(1);
      expect(errors.join('\n')).toContain('ssh-keyscan failed');
      expect(errors.join('\n')).toContain('timed out after 200ms');
      expect(confirm).not.toHaveBeenCalled();
      expect(Date.now() - started).toBeLessThan(2000);
      expect(readFileSync(knownHostsPath(), 'utf8')).toBe('other.example ssh-ed25519 OLDKEY\n');
      expect(JSON.parse(readFileSync(userRegistryPath(), 'utf8'))).toEqual([
        { name: 'existing', host: 'existing.example.com' },
      ]);
      expect(await waitUntilTerminated(bgPid)).toBe(true);
    } finally {
      try {
        process.kill(bgPid, 'SIGKILL');
      } catch {
        // The escalation timer already terminated the background process.
      }
    }
  });

  it('records a timeout as failure even when the wrapper exits zero on SIGTERM', async () => {
    installFake('ssh-keyscan', `trap 'exit 0' TERM\necho $$ > "${join(root, 'exit-zero-pid')}"\nwhile :; do :; done`);
    const confirm = vi.fn(async () => true);
    const started = Date.now();
    await sshCommand({ confirm, commandTimeoutMs: 200 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ssh-keyscan failed');
    expect(errors.join('\n')).toContain('timed out after 200ms');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    const pid = Number(readFileSync(join(root, 'exit-zero-pid'), 'utf8').trim());
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
