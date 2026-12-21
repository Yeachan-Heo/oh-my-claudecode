/**
 * `omc ssh add|list|remove`: registry writes, validation, the scope flag, and --trust-host with a fake ssh-keyscan and
 * ssh-keygen on PATH. HOME and OMC_HOME point at temporary directories, so no real known_hosts or registry is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { sshCommand } from '../ssh.js';

const readlineMock = vi.hoisted(() => ({
  answers: [] as Array<string | Error>,
  questions: [] as string[],
  closeCount: 0,
  closeOnQuestion: false,
}));

vi.mock('readline/promises', () => ({
  createInterface: () => {
    const closeListeners: Array<() => void> = [];
    const emitClose = (): void => {
      for (const listener of closeListeners.splice(0)) listener();
    };
    return {
      question: (question: string) => {
        readlineMock.questions.push(question);
        if (readlineMock.closeOnQuestion) {
          readlineMock.closeOnQuestion = false;
          queueMicrotask(emitClose);
          return new Promise<never>(() => {});
        }
        const next = readlineMock.answers.shift();
        if (next instanceof Error) return Promise.reject(next);
        if (next === undefined) return Promise.reject(new Error('no fake readline answer'));
        return Promise.resolve(next);
      },
      once: (event: string, listener: () => void) => {
        if (event === 'close') closeListeners.push(listener);
      },
      close: () => {
        readlineMock.closeCount += 1;
        emitClose();
      },
    };
  },
}));

const fsMock = vi.hoisted(() => ({
  onKnownHostsOpen: null as (() => void) | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((...args: unknown[]) => {
      const target = args[0];
      if (typeof target === 'string' && target.endsWith('known_hosts') && fsMock.onKnownHostsOpen) {
        const hook = fsMock.onKnownHostsOpen;
        fsMock.onKnownHostsOpen = null;
        hook();
      }
      return (actual.openSync as (...openArgs: unknown[]) => unknown)(...args);
    }) as typeof actual.openSync,
  };
});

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

async function runWithTty(args: string[], answers: Array<string | Error>): Promise<void> {
  const savedTty = process.stdin.isTTY;
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  readlineMock.answers.push(...answers);
  try {
    await sshCommand().parseAsync(args, { from: 'user' });
  } finally {
    Object.defineProperty(process.stdin, 'isTTY', { value: savedTty, configurable: true });
  }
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
  readlineMock.answers.length = 0;
  readlineMock.questions.length = 0;
  readlineMock.closeCount = 0;
  readlineMock.closeOnQuestion = false;
  fsMock.onKnownHostsOpen = null;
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

  it('prints no hosts registered when both registries are empty', async () => {
    await run(['list']);
    expect(process.exitCode).toBeUndefined();
    expect(logs).toEqual(['no hosts registered']);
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

  it('serializes add with a concurrent writer so neither host is lost', async () => {
    const lock = acquireFileLockSync(lockPathFor(userRegistryPath()));
    expect(lock).not.toBeNull();
    const adding = run(['add', 'prod', 'example.com']);
    await new Promise((resolve) => setTimeout(resolve, 80));
    try {
      mkdirSync(join(root, 'omc-home'), { recursive: true });
      writeFileSync(userRegistryPath(), JSON.stringify([{ name: 'staging', host: 'staging.example.com' }]));
    } finally {
      releaseFileLockSync(lock!);
    }
    await adding;
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual([
      { name: 'staging', host: 'staging.example.com' },
      { name: 'prod', host: 'example.com' },
    ]);
  });

  it('serializes remove with a concurrent writer so the other host is kept', async () => {
    await run(['add', 'prod', 'example.com']);
    const lock = acquireFileLockSync(lockPathFor(userRegistryPath()));
    expect(lock).not.toBeNull();
    const removing = run(['remove', 'prod']);
    await new Promise((resolve) => setTimeout(resolve, 80));
    try {
      mkdirSync(join(root, 'omc-home'), { recursive: true });
      writeFileSync(
        userRegistryPath(),
        JSON.stringify([
          { name: 'prod', host: 'example.com' },
          { name: 'staging', host: 'staging.example.com' },
        ]),
      );
    } finally {
      releaseFileLockSync(lock!);
    }
    await removing;
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'staging', host: 'staging.example.com' }]);
  });

  it('preserves non-object raw entries when adding and removing hosts', async () => {
    mkdirSync(join(root, 'omc-home'), { recursive: true });
    writeFileSync(
      userRegistryPath(),
      JSON.stringify(['junk', null, { name: 'prod', host: 'example.com' }]),
    );
    await run(['add', 'staging', 'staging.example.com']);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual([
      'junk',
      null,
      { name: 'prod', host: 'example.com' },
      { name: 'staging', host: 'staging.example.com' },
    ]);
    await run(['remove', 'prod']);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual(['junk', null, { name: 'staging', host: 'staging.example.com' }]);
  });

  it('removes every entry with the requested name when the registry has duplicates', async () => {
    mkdirSync(join(root, 'omc-home'), { recursive: true });
    writeFileSync(
      userRegistryPath(),
      JSON.stringify([
        { name: 'prod', host: 'first.example.com' },
        { name: 'prod', host: 'second.example.com' },
      ]),
    );
    await run(['remove', 'prod']);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual([]);
  });

  it('refuses to write a registry that would grow past 64 KiB and leaves the file unchanged', async () => {
    const entries: Array<{ name: string; host: string }> = [];
    const sizeOf = (list: unknown[]): number => Buffer.byteLength(JSON.stringify(list, null, 2), 'utf8');
    let index = 0;
    while (sizeOf([...entries, { name: `host-${index}`, host: 'a'.repeat(150) }]) <= 64 * 1024) {
      entries.push({ name: `host-${index}`, host: 'a'.repeat(150) });
      index += 1;
    }
    while (sizeOf([...entries, { name: `host-${index}`, host: 'a' }]) <= 64 * 1024) {
      entries.push({ name: `host-${index}`, host: 'a' });
      index += 1;
    }
    const initial = JSON.stringify(entries, null, 2);
    expect(sizeOf([...entries, { name: 'prod', host: 'example.com' }])).toBeGreaterThan(64 * 1024);
    mkdirSync(join(root, 'omc-home'), { recursive: true });
    writeFileSync(userRegistryPath(), initial);
    await run(['add', 'prod', 'example.com']);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('larger than 65536 bytes');
    expect(readFileSync(userRegistryPath(), 'utf8')).toBe(initial);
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

  it('propagates ssh-keyscan stderr diagnostics and writes nothing', async () => {
    installFake('ssh-keyscan', 'echo "keyscan diagnostic" >&2\nexit 1');
    const confirm = vi.fn(async () => true);
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('keyscan diagnostic');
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

  it('enrolls an ECDSA-only host key', async () => {
    installFake('ssh-keyscan', `printf 'example.com ecdsa-sha2-nistp256 AAAAEECDSA\\n'`);
    await run(['add', 'ecdsa', 'example.com', '--trust-host'], async () => true);
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(root, 'keygen-input'), 'utf8')).toContain('ecdsa-sha2-nistp256 AAAAEECDSA');
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('example.com ecdsa-sha2-nistp256 AAAAEECDSA\n');
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'ecdsa', host: 'example.com' }]);
  });

  it('enrolls an RSA-only host key', async () => {
    installFake('ssh-keyscan', `printf 'example.com ssh-rsa AAAARSAONLY\\n'`);
    await run(['add', 'rsa', 'example.com', '--trust-host'], async () => true);
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(root, 'keygen-input'), 'utf8')).toContain('ssh-rsa AAAARSAONLY');
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('example.com ssh-rsa AAAARSAONLY\n');
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'rsa', host: 'example.com' }]);
  });

  it('prefers ECDSA over RSA when both keys are offered', async () => {
    installFake(
      'ssh-keyscan',
      `printf 'example.com ssh-rsa AAAARSA\\nexample.com ecdsa-sha2-nistp384 AAAAEECDSA\\n'`,
    );
    await run(['add', 'ecdsa-pref', 'example.com', '--trust-host'], async () => true);
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(root, 'keygen-input'), 'utf8')).toContain('ecdsa-sha2-nistp384 AAAAEECDSA');
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('example.com ecdsa-sha2-nistp384 AAAAEECDSA\n');
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'ecdsa-pref', host: 'example.com' }]);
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

  it('refuses a name that another command registers while the confirmation is open', async () => {
    await run(['add', 'prod', 'example.com', '--trust-host'], async () => {
      mkdirSync(join(root, 'omc-home'), { recursive: true });
      writeFileSync(userRegistryPath(), JSON.stringify([{ name: 'prod', host: 'other.example.com' }]));
      return true;
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('"prod" is already registered');
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'other.example.com' }]);
    expect(existsSync(knownHostsPath())).toBe(false);
  });

  it('strips brackets from an IPv6 literal when calling ssh-keyscan', async () => {
    installFake(
      'ssh-keyscan',
      `printf "%s\\n" "$*" > "${join(root, 'scan-args')}"\nprintf '::1 ssh-ed25519 AAAAFAKE\\n'`,
    );
    await run(['add', 'loop', '[::1]', '--trust-host'], async () => true);
    expect(process.exitCode).toBeUndefined();
    const scanArgs = readFileSync(join(root, 'scan-args'), 'utf8');
    expect(scanArgs.trim()).toBe('-T 10 -t ed25519,ecdsa,rsa ::1');
    expect(scanArgs).not.toContain('[::1]');
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'loop', host: '[::1]' }]);
  });

  it('does not turn a bracketed non-IPv6 host into an ssh-keyscan option', async () => {
    installFake(
      'ssh-keyscan',
      `printf "%s\\n" "$*" > "${join(root, 'scan-args')}"\nprintf '[-fhosts] ssh-ed25519 AAAAFAKE\\n'`,
    );
    await run(['add', 'odd', '[-fhosts]', '--trust-host'], async () => true);
    expect(process.exitCode).toBeUndefined();
    const scanArgs = readFileSync(join(root, 'scan-args'), 'utf8');
    expect(scanArgs.trim()).toBe('-T 10 -t ed25519,ecdsa,rsa [-fhosts]');
    expect(scanArgs).not.toMatch(/(^| )-fhosts( |$)/);
  });

  it('writes nothing and does not prompt when ssh-keygen fails', async () => {
    installFake('ssh-keygen', 'exit 1');
    const confirm = vi.fn(async () => true);
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ssh-keygen failed');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('propagates ssh-keygen stderr diagnostics and writes nothing', async () => {
    installFake('ssh-keygen', 'echo "keygen diagnostic" >&2\nexit 1');
    const confirm = vi.fn(async () => true);
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('keygen diagnostic');
    expect(confirm).not.toHaveBeenCalled();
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
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
    const pid = Number(readFileSync(join(root, 'keygen-timeout-pid'), 'utf8').trim());
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it.each([
    ['without a trailing newline', 'other.example ssh-ed25519 OLDKEY'],
    ['with a trailing newline', 'other.example ssh-ed25519 OLDKEY\n'],
  ])('appends a new line to a nonempty known_hosts %s', async (_label, existing) => {
    mkdirSync(join(root, 'home', '.ssh'), { recursive: true });
    writeFileSync(knownHostsPath(), existing);
    await run(['add', 'prod', 'example.com', '--trust-host'], async () => true);
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe(
      'other.example ssh-ed25519 OLDKEY\nexample.com ssh-ed25519 AAAAFAKE\n',
    );
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
  });

  it('rolls back the registry entry when writing known_hosts fails and allows a retry', async () => {
    mkdirSync(join(root, 'home', '.ssh', 'known_hosts'), { recursive: true });
    const confirm = vi.fn(async () => true);
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(process.exitCode).toBe(1);
    expect(errors.length).toBeGreaterThan(0);
    expect(readRegistry(userRegistryPath())).toEqual([]);
    process.exitCode = undefined;
    rmSync(join(root, 'home', '.ssh', 'known_hosts'), { recursive: true, force: true });
    await run(['add', 'prod', 'example.com', '--trust-host'], confirm);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('example.com ssh-ed25519 AAAAFAKE\n');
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

  it('adds the host after a yes from the production TTY prompt', async () => {
    await runWithTty(['add', 'prod', 'example.com', '--trust-host'], ['yes']);
    expect(process.exitCode).toBeUndefined();
    expect(readlineMock.questions).toHaveLength(1);
    expect(readlineMock.questions[0]).toContain('SHA256:fakefingerprint');
    expect(readlineMock.questions[0]).toContain('Add it to known_hosts?');
    expect(readlineMock.closeCount).toBe(1);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
    expect(readFileSync(knownHostsPath(), 'utf8')).toBe('example.com ssh-ed25519 AAAAFAKE\n');
  });

  it('refuses after a no from the production TTY prompt and closes the interface', async () => {
    await runWithTty(['add', 'prod', 'example.com', '--trust-host'], ['no']);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('host key not trusted');
    expect(readlineMock.closeCount).toBe(1);
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('closes the TTY interface and writes nothing when the prompt rejects', async () => {
    await runWithTty(['add', 'prod', 'example.com', '--trust-host'], [new Error('prompt failed')]);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('prompt failed');
    expect(readlineMock.closeCount).toBe(1);
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('writes nothing when ssh-keyscan cannot be spawned', async () => {
    rmSync(join(bin, 'ssh-keyscan'));
    process.env.PATH = bin;
    const confirm = vi.fn(async () => true);
    const started = Date.now();
    await sshCommand({ confirm, commandTimeoutMs: 30_000 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ssh-keyscan failed');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('writes nothing when ssh-keygen cannot be spawned', async () => {
    rmSync(join(bin, 'ssh-keygen'));
    process.env.PATH = bin;
    const confirm = vi.fn(async () => true);
    const started = Date.now();
    await sshCommand({ confirm, commandTimeoutMs: 30_000 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ssh-keygen failed');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('holds the registry lock while updating known_hosts', async () => {
    mkdirSync(join(root, 'home', '.ssh'), { recursive: true });
    writeFileSync(knownHostsPath(), 'other.example ssh-ed25519 OLDKEY\n');
    let lockHeld = false;
    fsMock.onKnownHostsOpen = () => {
      const lock = acquireFileLockSync(lockPathFor(userRegistryPath()), { timeoutMs: 0 });
      lockHeld = lock === null;
      if (lock) releaseFileLockSync(lock);
    };
    try {
      await run(['add', 'prod', 'example.com', '--trust-host'], async () => true);
    } finally {
      fsMock.onKnownHostsOpen = null;
    }
    expect(lockHeld).toBe(true);
    expect(process.exitCode).toBeUndefined();
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
  });

  it('treats TTY EOF on the trust prompt as a refusal', async () => {
    readlineMock.closeOnQuestion = true;
    await runWithTty(['add', 'prod', 'example.com', '--trust-host'], []);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('host key not trusted');
    expect(readlineMock.closeCount).toBe(1);
    expect(existsSync(knownHostsPath())).toBe(false);
    expect(existsSync(userRegistryPath())).toBe(false);
  });

  it('rejects a FIFO known_hosts without blocking and rolls back the registry', async () => {
    mkdirSync(join(root, 'home', '.ssh'), { recursive: true });
    execFileSync('mkfifo', [knownHostsPath()]);
    const started = Date.now();
    await run(['add', 'prod', 'example.com', '--trust-host'], async () => true);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('is not a regular file');
    expect(readRegistry(userRegistryPath())).toEqual([]);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe.skipIf(!posix)('omc ssh registry lock path', () => {
  it('reaps an aged FIFO lock path without blocking and adds the host', async () => {
    mkdirSync(join(root, 'omc-home'), { recursive: true });
    const lockPath = lockPathFor(userRegistryPath());
    execFileSync('mkfifo', [lockPath]);
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldTime, oldTime);
    const started = Date.now();
    await run(['add', 'prod', 'example.com']);
    expect(process.exitCode).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
    expect(existsSync(lockPath)).toBe(false);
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

  it('uses a marked non-git workspace for project scope without touching the user registry', async () => {
    const workspace = join(root, 'workspace');
    const child = join(workspace, 'child');
    mkdirSync(child, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    const savedStateDir = process.env.OMC_STATE_DIR;
    const savedTmp = process.env.TMPDIR;
    delete process.env.OMC_STATE_DIR;
    process.env.TMPDIR = join(root, 'os-tmp');
    process.chdir(child);
    try {
      await run(['add', 'home', 'home.example.com']);
      await run(['add', 'staging', 'staging.example.com', '--scope', 'project']);
      expect(process.exitCode).toBeUndefined();
      expect(readRegistry(userRegistryPath())).toEqual([{ name: 'home', host: 'home.example.com' }]);
      expect(readRegistry(join(workspace, '.omc', 'ssh-hosts.json'))).toEqual([
        { name: 'staging', host: 'staging.example.com' },
      ]);
      await run(['remove', 'home', '--scope', 'project']);
      expect(process.exitCode).toBe(1);
      expect(readRegistry(userRegistryPath())).toEqual([{ name: 'home', host: 'home.example.com' }]);
    } finally {
      process.chdir(repo);
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    }
  });

  it('refuses project scope when .omc points at the user registry directory', async () => {
    mkdirSync(join(root, 'omc-home'), { recursive: true });
    symlinkSync(join(root, 'omc-home'), join(repo, '.omc'), process.platform === 'win32' ? 'junction' : 'dir');
    await run(['add', 'prod', 'example.com']);
    expect(process.exitCode).toBeUndefined();
    await run(['remove', 'prod', '--scope', 'project']);
    expect(process.exitCode).toBe(1);
    expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
  });

  it('refuses project scope outside a git repository or workspace without touching the user registry', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const savedStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    process.chdir(plain);
    try {
      await run(['add', 'prod', 'example.com']);
      await run(['add', 'staging', 'staging.example.com', '--scope', 'project']);
      expect(process.exitCode).toBe(1);
      expect(errors.join('\n')).toContain('no project root');
      process.exitCode = undefined;
      await run(['remove', 'prod', '--scope', 'project']);
      expect(process.exitCode).toBe(1);
      expect(readRegistry(userRegistryPath())).toEqual([{ name: 'prod', host: 'example.com' }]);
    } finally {
      process.chdir(repo);
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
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

  it('lists a host with its user, port and absolute key path', async () => {
    const key = join(repo, 'id_test');
    writeFileSync(key, 'key');
    await run(['add', 'prod', 'example.com', '--user', 'deploy', '--port', '2222', '--key', 'id_test']);
    expect(process.exitCode).toBeUndefined();
    logs.length = 0;
    await run(['list']);
    expect(logs).toEqual([`prod  deploy@example.com  port 2222  key ${key}  [user]`]);
  });
});
