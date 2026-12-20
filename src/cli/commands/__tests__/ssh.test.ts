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
  it('with --trust-host, confirms the key first and resolves the root with that key trusted', async () => {
    installFake('ssh-keyscan', 'printf "example.com ssh-ed25519 AAAAFAKE\\n"');
    installFake('ssh-keygen', `cat > "${join(root, 'keygen-input')}"\necho "256 SHA256:fakefingerprint example.com (ED25519)"`);
    installFake(
      'ssh',
      'for arg in "$@"; do case "$arg" in UserKnownHostsFile=*) kh="${arg#UserKnownHostsFile=}";; esac; done\n' +
        "if [ -n \"$kh\" ] && grep -q AAAAFAKE \"$kh\"; then printf '/srv/app\\n'; exit 0; fi\n" +
        "echo 'Host key verification failed.' >&2\nexit 255",
    );
    const confirm = vi.fn(async () => true);
    await run(['add', 'prod', 'example.com', '--root', '/home/u/app', '--trust-host'], confirm);

    expect(process.exitCode).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com', root: '/srv/app' }]);
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('example.com ssh-ed25519 AAAAFAKE\n');
  });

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

  it('reports an untrusted host key as a connect failure, not as a bad root, when ssh exits 255', async () => {
    installFake('ssh', "echo 'Host key verification failed.' >&2\nexit 255");
    await run(['add', 'prod', 'example.com', '--root', '/home/u/app']);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('verify its host key');
    expect(errors.join('\n')).toContain('Host key verification failed.');
    expect(errors.join('\n')).not.toContain('is not a directory');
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

  it('scans the given port and stores the bracketed known_hosts line of a non-default port', async () => {
    installFake('ssh-keyscan', `echo "$@" > "${join(root, 'scan-args')}"\ncat "${join(root, 'scan-output')}"`);
    writeFileSync(join(root, 'scan-output'), '[example.com]:2222 ssh-ed25519 AAAAFAKE\n');
    await run(['add', 'prod', 'example.com', '--port', '2222', '--trust-host'], async () => true);
    expect(readFileSync(join(root, 'scan-args'), 'utf8')).toContain('-p 2222');
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('[example.com]:2222 ssh-ed25519 AAAAFAKE\n');
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com', port: 2222 }]);
  });

  it('writes nothing and runs no prompt when ssh-keyscan fails', async () => {
    installFake('ssh-keyscan', 'exit 1');
    const confirm = vi.fn(async () => true);
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ssh-keyscan failed');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('writes nothing and runs no prompt when the host offers no ed25519, ecdsa or rsa key', async () => {
    writeFileSync(join(root, 'scan-output'), '# example.com:22 SSH-2.0-fake\nexample.com ssh-dss AAADSS\n');
    installFake('ssh-keyscan', `cat "${join(root, 'scan-output')}"`);
    const confirm = vi.fn(async () => true);
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('no ed25519, ecdsa or rsa host key');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('adds a project host with --trust-host and --scope project', async () => {
    await run(['add', 'staging', 'staging.example.com', '--scope', 'project', '--trust-host'], async () => true);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(projectRegistryPath())).toEqual([{ name: 'staging', host: 'staging.example.com' }]);
    expect(existsSync(userRegistryPath())).toBe(false);
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('example.com ssh-ed25519 AAAAFAKE\n');
  });

  it('keeps an entry that another command adds while the confirmation is open', async () => {
    await run(['add', 'prod', 'example.com', '--trust-host'], async () => {
      mkdirSync(join(root, 'omc-home'), { recursive: true });
      writeFileSync(userRegistryPath(), JSON.stringify([{ name: 'staging', host: 'staging.example.com' }]));
      return true;
    });
    expect(readRegistry(userRegistryPath())).toEqual([
      { name: 'staging', host: 'staging.example.com' },
      { name: 'prod', host: 'example.com' },
    ]);
  });

  it('refuses without a prompt when stdin is not a terminal and no confirm is given', async () => {
    const savedTty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: undefined, configurable: true });
    try {
      await run(['add', 'prod', 'example.com', '--trust-host']);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: savedTty, configurable: true });
    }
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('host key not trusted');
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
  });
});

describe('omc ssh scope and key options', () => {
  it('refuses an invalid --scope for add, list and remove', async () => {
    await run(['add', 'prod', 'example.com', '--scope', 'team']);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run(['list', '--scope', 'team']);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run(['remove', 'prod', '--scope', 'team']);
    expect(process.exitCode).toBe(1);
    expect(errors.filter((line) => line === 'scope must be user or project')).toHaveLength(3);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('lists only the registry that --scope names', async () => {
    await run(['add', 'home', 'home.example.com']);
    await run(['add', 'staging', 'staging.example.com', '--scope', 'project']);
    logs.length = 0;
    await run(['list', '--scope', 'project']);
    expect(logs.join('\n')).toContain('staging');
    expect(logs.join('\n')).not.toContain('home.example.com');
  });

  it('removes a host from the project registry with --scope project and leaves the user registry alone', async () => {
    await run(['add', 'prod', 'example.com']);
    await run(['add', 'staging', 'staging.example.com', '--scope', 'project']);
    await run(['remove', 'staging', '--scope', 'project']);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(projectRegistryPath())).toEqual([]);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
  });

  it('stores --key as an absolute path and refuses a key file that does not exist', async () => {
    writeFileSync(join(repo, 'id_test'), 'key');
    await run(['add', 'prod', 'example.com', '--key', 'id_test']);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com', key: join(repo, 'id_test') }]);
    await run(['add', 'other', 'example.com', '--key', 'missing_key']);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('key must be an absolute path to an existing file');
    expect(readRegistry(userRegistryPath())).toHaveLength(1);
  });
});
