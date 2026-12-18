/**
 * `omc ssh add|list|remove`: registry writes, validation, the scope flag, and --trust-host with a fake ssh-keyscan and
 * ssh-keygen on PATH. HOME and OMC_HOME point at temporary directories, so no real known_hosts or registry is touched.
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

function projectRegistryPath(): string {
  return join(repo, '.omc', 'ssh-hosts.json');
}

function readRegistry(path: string): unknown[] {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown[];
}

async function run(args: string[], confirm?: (question: string) => Promise<boolean>): Promise<void> {
  await sshCommand({ confirm }).parseAsync(args, { from: 'user' });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-ssh-cli-'));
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

describe('omc ssh add, list, remove', () => {
  it('adds a host to the user registry and list shows it', async () => {
    await run(['add', 'prod', 'example.com', '--user', 'deploy', '--port', '2222']);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com', user: 'deploy', port: 2222 }]);
    await run(['list']);
    expect(logs.join('\n')).toContain('prod');
    expect(logs.join('\n')).toContain('example.com');
  });

  it('writes to the project registry with --scope project', async () => {
    await run(['add', 'staging', 'staging.example.com', '--scope', 'project']);
    expect(readRegistry(projectRegistryPath())).toEqual([{ name: 'staging', host: 'staging.example.com' }]);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('refuses a host that starts with a dash, passed after --', async () => {
    await run(['add', 'prod', '--', '-oProxyCommand=x']);
    expect(process.exitCode).toBe(1);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('refuses a name that is already registered in the same scope', async () => {
    await run(['add', 'prod', 'example.com']);
    await run(['add', 'prod', 'other.example.com']);
    expect(process.exitCode).toBe(1);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
  });

  it('removes a registered host', async () => {
    await run(['add', 'prod', 'example.com']);
    await run(['remove', 'prod']);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual([]);
  });

  it('exits with a non-zero code when removing a host that is not registered', async () => {
    await run(['remove', 'missing']);
    expect(process.exitCode).toBe(1);
  });

  it('refuses to change a registry file that is not a JSON array', async () => {
    mkdirSync(join(root, 'omc-home'), { recursive: true });
    writeFileSync(userRegistryPath(), '{"hosts": []}');
    await run(['add', 'prod', 'example.com']);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(userRegistryPath(), 'utf8')).toBe('{"hosts": []}');
  });
});

describe.skipIf(!posix)('omc ssh add --root', () => {
  it('stores the canonical root that the remote shell reports', async () => {
    installFake('ssh', "printf '/srv/app\\n'");
    await run(['add', 'prod', 'example.com', '--root', '/home/u/app']);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com', root: '/srv/app' }]);
  });

  it('refuses a root that is not an absolute path, before ssh runs', async () => {
    installFake('ssh', `echo ran > "${join(root, 'ssh-ran')}"`);
    await run(['add', 'prod', 'example.com', '--root', 'app']);
    expect(process.exitCode).toBe(1);
    expect(existsSync(userRegistryPath())).toBe(false);
    expect(existsSync(join(root, 'ssh-ran'))).toBe(false);
  });

  it('refuses the host when the remote directory cannot be entered', async () => {
    installFake('ssh', 'exit 1');
    await run(['add', 'prod', 'example.com', '--root', '/home/u/app']);
    expect(process.exitCode).toBe(1);
    expect(existsSync(userRegistryPath())).toBe(false);
  });
});

describe.skipIf(!posix)('omc ssh add --trust-host', () => {
  beforeEach(() => {
    installFake(
      'ssh-keyscan',
      'printf "# example.com:22 SSH-2.0-fake\\nexample.com ssh-rsa AAAARSA\\nexample.com ssh-ed25519 AAAAFAKE\\n"',
    );
    installFake('ssh-keygen', `cat > "${join(root, 'keygen-input')}"\necho "256 SHA256:fakefingerprint example.com (ED25519)"`);
  });

  it('shows the fingerprint of the ed25519 key and adds one line to known_hosts after a yes', async () => {
    const confirm = vi.fn(async (_question: string) => true);
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain('SHA256:fakefingerprint');
    expect(readFileSync(join(root, 'keygen-input'), 'utf8')).toContain('AAAAFAKE');
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('example.com ssh-ed25519 AAAAFAKE\n');
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
  });

  it('leaves known_hosts and the registry unchanged after a no', async () => {
    const confirm = vi.fn(async () => false);
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(process.exitCode).toBe(1);
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('does not add a line that is already in known_hosts', async () => {
    mkdirSync(join(root, 'home', '.ssh'), { recursive: true });
    writeFileSync(knownHostsPath(), 'example.com ssh-ed25519 AAAAFAKE\n');
    await run(['add', 'prod', 'example.com', '--trust-host'], async () => true);
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('example.com ssh-ed25519 AAAAFAKE\n');
  });
});
