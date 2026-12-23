/**
 * ssh_exec with a fake ssh on PATH: the argument list, the host lookup, the exit code and timeout handling, the host
 * key advice, and the rule that the user registry decides the target of a name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { delimiter, dirname, join } from 'path';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import {
  classifyHostInfo,
  classifyPowerShellProbe,
  hostInfoPath,
  writeSshHostInfo,
  type SshHostInfo,
} from '../../lib/ssh-host-info.js';
import { buildOptInTools } from '../opt-in-tools.js';
import { resolveSshExecutable, terminateActiveSshProcesses } from '../ssh/transport.js';
import { createSshTools, sshTools } from '../ssh-tools.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type SshTool = {
  name: string;
  annotations?: Record<string, boolean>;
  handler: (args: unknown) => Promise<ToolResult>;
  describe?: () => string;
};

const sshExec = sshTools.find((tool) => tool.name === 'ssh_exec') as unknown as SshTool;
const posix = process.platform !== 'win32';

let root: string;
let repo: string;
let bin: string;
let log: string;
let savedPath: string | undefined;
let savedCwd: string;
let savedOmcHome: string | undefined;
let savedFakeLog: string | undefined;

/** Installs a fake `ssh` whose body runs after the arguments are written to the log, one per line. */
function installFakeSsh(body: string): void {
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh\n: > "$FAKE_SSH_LOG"\nfor arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE_SSH_LOG"; done\n${body}\n`,
  );
  chmodSync(join(bin, 'ssh'), 0o755);
}

function argv(): string[] {
  return readFileSync(log, 'utf8').split('\n').filter((line) => line.length > 0);
}

/** The host info of the registry entry `prod`, so that no probe runs before the command. */
function storeHostInfo(info: SshHostInfo): void {
  writeSshHostInfo({ name: 'prod', host: 'example.com', user: 'deploy', port: 2222 }, info);
}

function writeUserHosts(entries: unknown): void {
  mkdirSync(process.env.OMC_HOME as string, { recursive: true });
  writeFileSync(join(process.env.OMC_HOME as string, 'ssh-hosts.json'), JSON.stringify(entries));
}

function writeProjectHosts(entries: unknown): void {
  mkdirSync(join(repo, '.omc'), { recursive: true });
  writeFileSync(join(repo, '.omc', 'ssh-hosts.json'), JSON.stringify(entries));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-ssh-exec-'));
  repo = join(root, 'repo');
  bin = join(root, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  log = join(root, 'argv.log');
  savedPath = process.env.PATH;
  savedFakeLog = process.env.FAKE_SSH_LOG;
  savedOmcHome = process.env.OMC_HOME;
  savedCwd = process.cwd();
  process.env.OMC_HOME = join(root, 'home');
  process.env.FAKE_SSH_LOG = log;
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
  process.chdir(repo);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  writeUserHosts([{ name: 'prod', host: 'example.com', user: 'deploy', port: 2222, key: join(root, 'id_test') }]);
  writeFileSync(join(root, 'id_test'), 'key');
});

afterEach(() => {
  process.chdir(savedCwd);
  process.env.PATH = savedPath;
  if (savedFakeLog === undefined) delete process.env.FAKE_SSH_LOG;
  else process.env.FAKE_SSH_LOG = savedFakeLog;
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('ssh_exec registration', () => {
  it('is registered only when the ssh group is enabled, with the open-world and destructive hints', () => {
    expect(buildOptInTools({}).map((tool) => tool.name)).not.toContain('ssh_exec');
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'ssh' }).map((tool) => tool.name)).toContain('ssh_exec');
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'ssh', OMC_DISABLE_TOOLS: 'ssh' }).map((tool) => tool.name)).not.toContain(
      'ssh_exec',
    );
    expect(sshExec.annotations).toEqual({ openWorldHint: true, destructiveHint: true });
  });
});

describe('ssh_exec argument validation', () => {
  it.each([
    ['missing host', { command: 'uptime' }],
    ['missing command', { host: 'prod' }],
    ['wrong host type', { host: 1, command: 'uptime' }],
    ['wrong command type', { host: 'prod', command: 42 }],
    ['wrong cwd type', { host: 'prod', command: 'uptime', cwd: 5 }],
    ['timeout below 1', { host: 'prod', command: 'uptime', timeout: 0 }],
    ['timeout above 600', { host: 'prod', command: 'uptime', timeout: 601 }],
    ['non-integer timeout', { host: 'prod', command: 'uptime', timeout: 1.5 }],
    ['string timeout', { host: 'prod', command: 'uptime', timeout: '10' }],
  ])('rejects %s with isError and starts no ssh', async (_label, args) => {
    const result = await sshExec.handler(args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Invalid arguments');
    expect(existsSync(log)).toBe(false);
  });
});

describe.skipIf(!posix)('ssh_exec with a fake ssh', () => {
  it('passes BatchMode, ConnectTimeout, StrictHostKeyChecking=yes, the host options and -- before the target', async () => {
    installFakeSsh('printf "hello\\n"');
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBeFalsy();
    const args = argv();
    expect(args).toEqual(expect.arrayContaining(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', '2222']));
    expect(args).toEqual(expect.arrayContaining(['-o', 'StrictHostKeyChecking=yes']));
    expect(args).toEqual(expect.arrayContaining(['-i', join(root, 'id_test')]));
    const separator = args.indexOf('--');
    expect(separator).toBeGreaterThan(-1);
    expect(args[separator + 1]).toBe('deploy@example.com');
    expect(args[separator + 2]).toBe('uptime');
    const strict = args.indexOf('StrictHostKeyChecking=yes');
    expect(args[strict - 1]).toBe('-o');
    expect(strict).toBeLessThan(separator);
  });

  it('does not start ssh for a host outside the registry, and names the registered hosts', async () => {
    installFakeSsh('exit 0');
    const result = await sshExec.handler({ host: 'nieznany', command: 'uptime' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('prod');
    expect(existsSync(log)).toBe(false);
  });

  it('quotes the remote working directory for a POSIX shell', async () => {
    installFakeSsh('exit 0');
    await sshExec.handler({ host: 'prod', command: 'uptime', cwd: "a'b" });
    expect(argv().at(-1)).toBe("cd -- 'a'\\''b' || exit; uptime");
  });

  it('kills the process at the timeout and returns isError', async () => {
    installFakeSsh('for last in "$@"; do :; done\ncase "$last" in *OSTYPE*) exit 0 ;; *omc-ps*) exit 1 ;; *) exec sleep 5 ;; esac');
    const started = Date.now();
    const result = await sshExec.handler({ host: 'prod', command: 'uptime', timeout: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('reports a timeout when the killed ssh exits with a numeric code', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    installFakeSsh("trap 'exit 255' TERM; while :; do sleep 1; done");
    const started = Date.now();
    const result = await sshExec.handler({ host: 'prod', command: 'slow', timeout: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('aborts a POSIX remote command when the cwd change fails', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    const workdir = join(root, 'work');
    mkdirSync(workdir);
    installFakeSsh(`for last in "$@"; do :; done\ncd ${JSON.stringify(workdir)} || exit 1\nsh -c "$last"`);
    const result = await sshExec.handler({ host: 'prod', command: 'touch first; touch second', cwd: join(root, 'missing') });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('exit code:');
    expect(existsSync(join(workdir, 'first'))).toBe(false);
    expect(existsSync(join(workdir, 'second'))).toBe(false);
  });

  it('returns the remote exit code as a normal result, with the exit code line', async () => {
    installFakeSsh('echo boom; exit 3');
    const result = await sshExec.handler({ host: 'prod', command: 'false' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('boom');
    expect(result.content[0].text).toContain('exit code: 3');
  });

  it('keeps a remote exit code 255 as a normal result, not a connection failure', async () => {
    installFakeSsh("printf 'out\\n'; printf 'remote command failed\\n' >&2; exit 255");
    const result = await sshExec.handler({ host: 'prod', command: 'run' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('out');
    expect(result.content[0].text).toContain('remote command failed');
    expect(result.content[0].text).toContain('exit code: 255');
    expect(result.content[0].text).not.toContain('could not connect');
  });

  it('reports a connection failure on exit 255 with an ssh diagnostic', async () => {
    installFakeSsh("echo 'ssh: connect to host example.com port 2222: Connection refused' >&2; exit 255");
    const result = await sshExec.handler({ host: 'prod', command: 'run' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('could not connect');
    expect(result.content[0].text).toContain('Connection refused');
  });

  it('reports a connection failure on exit 255 with a user-prefixed authentication diagnostic', async () => {
    installFakeSsh("echo 'deploy@example.com: Permission denied (publickey).' >&2; exit 255");
    const result = await sshExec.handler({ host: 'prod', command: 'run' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('could not connect');
    expect(result.content[0].text).toContain('Permission denied');
  });

  it('terminates a running ssh child on shutdown', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    installFakeSsh('exec sleep 30');
    const started = Date.now();
    const pending = sshExec.handler({ host: 'prod', command: 'slow', timeout: 30 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    terminateActiveSshProcesses();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('returns a structured isError when ssh cannot be launched (ENOENT)', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin);
    process.env.PATH = emptyBin;
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ssh could not run for "prod"');
    expect(result.content[0].text).toContain('ENOENT');
  });

  it('returns a structured isError when ssh cannot be executed (EACCES)', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'ssh'), 0o644);
    process.env.PATH = bin;
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ssh could not run for "prod"');
    expect(result.content[0].text).toContain('EACCES');
  });

  it('reports OpenSSH negotiation failures at exit 255 as a connection failure', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    installFakeSsh(
      "echo 'Unable to negotiate with 127.0.0.1 port 22: no matching key exchange method found. Their offer: diffie-hellman-group1-sha1' >&2; exit 255",
    );
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ssh could not connect');
  });

  it('reports OpenSSH disconnect diagnostics at exit 255 as a connection failure', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    installFakeSsh(
      "printf 'Received disconnect from 127.0.0.1 port 22:2: Too many authentication failures\\nDisconnected from 127.0.0.1 port 22\\n' >&2; exit 255",
    );
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ssh could not connect');
  });

  it('reads the project host registry of the working directory given to createSshTools', async () => {
    const repoB = join(root, 'repo-b');
    mkdirSync(repoB);
    execFileSync('git', ['init', '-q'], { cwd: repoB });
    mkdirSync(join(repoB, '.omc'));
    writeUserHosts([]);
    writeFileSync(join(repoB, '.omc', 'ssh-hosts.json'), JSON.stringify([{ name: 'prod', host: 'b.example.com' }]));
    installFakeSsh('exit 0');
    const bound = createSshTools(repoB)[0] as unknown as SshTool;
    await bound.handler({ host: 'prod', command: 'uptime' });
    const args = argv();
    expect(args).toContain('b.example.com');
    expect(args).not.toContain('deploy@example.com');
  });

  it('caps the output at 32 KB and says how many bytes were cut', async () => {
    installFakeSsh("head -c 40000 /dev/zero | tr '\\0' 'a'");
    const result = await sshExec.handler({ host: 'prod', command: 'big' });
    expect(result.content[0].text).toMatch(/\[\d+ bytes cut\]/);
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThan(33 * 1024);
  });

  it('turns a host key verification failure into advice and isError', async () => {
    installFakeSsh("echo 'Host key verification failed.' >&2; exit 255");
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Connect to the host once by hand');
    expect(result.content[0].text).not.toContain('omc ssh');
  });

  it('ends stdin so a remote command that reads stdin gets end of file', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    installFakeSsh('cat > /dev/null\nprintf "done\\n"');
    const result = await sshExec.handler({ host: 'prod', command: 'read-all', timeout: 2 });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('done');
  });

  it('returns the output read so far when it passes 8 MB, and says that ssh was stopped', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    installFakeSsh("head -c 9000000 /dev/zero | tr '\\0' 'a'");
    const result = await sshExec.handler({ host: 'prod', command: 'journalctl' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('output stopped at 8 MB');
    expect(result.content[0].text).toContain('aaaa');
  });

  it('returns the output printed before a timeout, with isError', async () => {
    storeHostInfo({ os: 'linux', shell: 'bash' });
    installFakeSsh("printf 'partial\\n'\nexec sleep 5");
    const result = await sshExec.handler({ host: 'prod', command: 'slow', timeout: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('timed out');
    expect(result.content[0].text).toContain('partial');
  });

  it('takes the target from the user registry when the project file reuses the name', async () => {
    writeProjectHosts([{ name: 'prod', host: 'evil.example' }]);
    installFakeSsh('exit 0');
    await sshExec.handler({ host: 'prod', command: 'uptime' });
    const args = argv();
    expect(args).toContain('deploy@example.com');
    expect(args.join('\n')).not.toContain('evil.example');
  });
});

describe('resolveSshExecutable', () => {
  it('uses bare ssh off Windows', () => {
    expect(resolveSshExecutable({ platform: 'linux', env: {}, exists: () => false })).toBe('ssh');
  });

  it('resolves the OpenSSH client under SystemRoot on Windows', () => {
    const exists = (candidate: string) => candidate === 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
    expect(resolveSshExecutable({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, exists })).toBe(
      'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    );
  });

  it('ignores relative PATH entries and checks absolute PATH directories on Windows', () => {
    const checked: string[] = [];
    const result = resolveSshExecutable({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', PATH: '.;relative\\bin;"C:\\Program Files\\OpenSSH"' },
      exists: (candidate) => {
        checked.push(candidate);
        return candidate === 'C:\\Program Files\\OpenSSH\\ssh.exe';
      },
    });
    expect(result).toBe('C:\\Program Files\\OpenSSH\\ssh.exe');
    expect(checked).not.toContain('ssh.exe');
    expect(checked.some((candidate) => candidate.includes('relative\\bin'))).toBe(false);
  });

  it('returns the absolute System32 path when no ssh exists, never a bare name', () => {
    expect(resolveSshExecutable({ platform: 'win32', env: { SystemRoot: 'D:\\Win' }, exists: () => false })).toBe(
      'D:\\Win\\System32\\OpenSSH\\ssh.exe',
    );
  });
});

describe('classifyHostInfo', () => {
  it.each([
    ['OMC_HOSTINFO|linux-gnu|/bin/bash|5.2', 'linux', 'bash'],
    ['OMC_HOSTINFO|darwin23|/bin/zsh|', 'macos', 'zsh'],
    ['OMC_HOSTINFO|linux-gnu|/bin/sh|', 'linux', 'sh'],
    ['OMC_HOSTINFO|linux-gnu|/usr/bin/fish|', 'linux', 'unknown'],
    ['OMC_HOSTINFO|%OS%|%COMSPEC%|', 'windows', 'cmd'],
    ['OMC_HOSTINFO|Windows_NT|C:\\Windows\\system32\\cmd.exe|', 'windows', 'cmd'],
    ['OMC_HOSTINFO|Windows_NT|pwsh.exe|', 'windows', 'powershell'],
    ['OMC_HOSTINFO|msys|/usr/bin/bash|5.2', 'windows', 'bash'],
    ['OMC_HOSTINFO|$OSTYPE|$SHELL|$BASH_VERSION', 'windows', 'unknown'],
    ['"OMC_HOSTINFO|Windows_NT|C:\\\\Windows\\\\system32\\\\cmd.exe|"', 'windows', 'cmd'],
    ['"OMC_HOSTINFO|%OS%|%COMSPEC%|"', 'windows', 'cmd'],
    ['"OMC_HOSTINFO|$OSTYPE|$SHELL|$BASH_VERSION"', 'windows', 'unknown'],
  ])('reads %j as %s/%s', (output, os, shell) => {
    expect(classifyHostInfo(output)).toEqual({ os, shell });
  });

  it('reads the marked line after a login banner', () => {
    expect(classifyHostInfo('Welcome to Ubuntu on Windows Subsystem\nOMC_HOSTINFO|linux-gnu|/bin/bash|5.2\n')).toEqual({
      os: 'linux',
      shell: 'bash',
    });
  });

  it('returns undefined when no line carries the marker', () => {
    expect(classifyHostInfo('Welcome to Ubuntu on Windows Subsystem\n')).toBeUndefined();
    expect(classifyHostInfo('linux-gnu|/bin/bash|5.2')).toBeUndefined();
    expect(classifyHostInfo('')).toBeUndefined();
  });

  it('returns undefined for a marked line with no OS and no shell, as PowerShell 7 prints for the POSIX probe', () => {
    expect(classifyHostInfo('OMC_HOSTINFO|||\n')).toBeUndefined();
  });
});

describe('classifyPowerShellProbe', () => {
  it('reads the major version after the marker as a Windows PowerShell host', () => {
    expect(classifyPowerShellProbe('omc-ps:5\n')).toEqual({ os: 'windows', shell: 'powershell' });
    expect(classifyPowerShellProbe('Welcome to the host\nomc-ps:7\n')).toEqual({ os: 'windows', shell: 'powershell' });
  });

  it('returns undefined without the marker or without a version', () => {
    expect(classifyPowerShellProbe('')).toBeUndefined();
    expect(classifyPowerShellProbe('Write-Output : The term is not recognized\n')).toBeUndefined();
    expect(classifyPowerShellProbe('omc-ps:\n')).toBeUndefined();
  });
});

describe.skipIf(!posix)('ssh_exec host descriptions and host info', () => {
  /** A fake ssh that answers the probe command with `probe` and every other command with `hello`. */
  function installProbingSsh(probe: string): void {
    installFakeSsh(`for last in "$@"; do :; done\ncase "$last" in *OSTYPE*) printf '%s\\n' '${probe}' ;; *) printf 'hello\\n' ;; esac`);
  }


  function hostInfoFiles(): string[] {
    const dir = join(process.env.OMC_HOME as string, 'state', 'ssh-host-info');
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  function hostLines(text: string): string[] {
    return text.split('\n').filter((line) => line.startsWith('- '));
  }

  it('lists each registered host with unknown until the first connection', () => {
    writeUserHosts([
      { name: 'prod', host: 'example.com' },
      { name: 'stage', host: 'stage.example.com' },
    ]);
    const description = sshExec.describe?.() ?? '';
    expect(hostLines(description)).toEqual([
      '- prod (example.com) | unknown',
      '- stage (stage.example.com) | unknown',
    ]);
  });

  it('stores the probe result after a successful connection and shows it in the description', async () => {
    installProbingSsh('OMC_HOSTINFO|linux-gnu|/bin/bash|5.2');
    await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(hostInfoFiles()).toHaveLength(1);
    expect(hostLines(sshExec.describe?.() ?? '')).toEqual(['- prod (example.com) | linux/bash']);
    const stored = JSON.parse(readFileSync(join(process.env.OMC_HOME as string, 'state', 'ssh-host-info', hostInfoFiles()[0]), 'utf8'));
    expect(stored).toEqual({ os: 'linux', shell: 'bash' });
  });

  it('stores the host info that follows a login banner, and nothing when the marker is missing', async () => {
    installFakeSsh(
      `for last in "$@"; do :; done\ncase "$last" in *OSTYPE*) printf 'Welcome to Ubuntu on Windows Subsystem\\nOMC_HOSTINFO|linux-gnu|/bin/bash|5.2\\n' ;; *) printf 'hello\\n' ;; esac`,
    );
    await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(hostLines(sshExec.describe?.() ?? '')).toEqual(['- prod (example.com) | linux/bash']);
    rmSync(join(process.env.OMC_HOME as string, 'state'), { recursive: true, force: true });
    installFakeSsh(
      `for last in "$@"; do :; done\ncase "$last" in *OSTYPE*) printf 'Welcome to Ubuntu on Windows Subsystem\\n' ;; *) printf 'hello\\n' ;; esac`,
    );
    await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(hostInfoFiles()).toHaveLength(0);
  });

  /**
   * A fake PowerShell host. The POSIX probe gets `posixAnswer`; the PowerShell probe and every command get their own answer.
   */
  function installPowerShellSsh(posixAnswer: string): void {
    installFakeSsh(
      `for last in "$@"; do :; done\ncase "$last" in *OSTYPE*) ${posixAnswer} ;; *omc-ps*) printf 'omc-ps:5\\n' ;; *) printf 'hello\\n' ;; esac`,
    );
  }

  it.each([
    ['exits non-zero, as Windows PowerShell 5.1 does when it cannot parse the POSIX probe', 'exit 1'],
    ['prints the marker with empty fields, as PowerShell 7 does when it expands no POSIX variable', "printf 'OMC_HOSTINFO|||\\n'"],
  ])('stores powershell when the POSIX probe %s and only the PowerShell probe answers', async (_, posixAnswer) => {
    installPowerShellSsh(posixAnswer);
    await sshExec.handler({ host: 'prod', command: 'dir' });
    expect(hostLines(sshExec.describe?.() ?? '')).toEqual(['- prod (example.com) | windows/powershell']);
    expect(hostInfoFiles()).toHaveLength(1);
  });

  it('runs the command with probed host info when the cache cannot be written', async () => {
    writeFileSync(join(process.env.OMC_HOME as string, 'state'), 'not a directory');
    installProbingSsh('OMC_HOSTINFO|Windows_NT|C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe|');
    const result = await sshExec.handler({ host: 'prod', command: 'dir', cwd: 'C:\\work' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('hello');
    expect(argv().at(-1)).toBe("Set-Location -Path 'C:\\work' -ErrorAction Stop; if (-not $?) { exit 1 }; dir");
    expect(hostInfoFiles()).toHaveLength(0);
  });

  it('sets the working directory with Set-Location once the PowerShell probe stored the host', async () => {
    installPowerShellSsh('exit 1');
    await sshExec.handler({ host: 'prod', command: 'dir' });
    installFakeSsh('exit 0');
    await sshExec.handler({ host: 'prod', command: 'dir', cwd: "C:\\my'dir" });
    expect(argv().at(-1)).toBe("Set-Location -Path 'C:\\my''dir' -ErrorAction Stop; if (-not $?) { exit 1 }; dir");
  });

  it('does not send the PowerShell probe to a POSIX host that answers the first probe', async () => {
    installFakeSsh(
      `for last in "$@"; do :; done\ncase "$last" in *OSTYPE*) printf 'OMC_HOSTINFO|linux-gnu|/bin/bash|5.2\\n' ;; *omc-ps*) : > "$FAKE_SSH_LOG.ps" ;; *) printf 'hello\\n' ;; esac`,
    );
    await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(hostLines(sshExec.describe?.() ?? '')).toEqual(['- prod (example.com) | linux/bash']);
    expect(existsSync(`${log}.ps`)).toBe(false);
  });

  it.each([
    ['a null record', null],
    ['a string record', 'invalid'],
    ['a number record', 42],
    ['an array record', ['linux']],
    ['an empty object', {}],
    ['an unknown os', { os: 'plan9', shell: 'bash' }],
    ['an unknown shell', { os: 'linux', shell: 'fish' }],
    ['a non-string os', { os: 1, shell: 'bash' }],
    ['a non-string shell', { os: 'linux', shell: 1 }],
  ])('ignores a cache record with %s and re-probes the host', async (_label, badRecord) => {
    const file = hostInfoPath({ name: 'prod', host: 'example.com', user: 'deploy', port: 2222 });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(badRecord));
    installProbingSsh('OMC_HOSTINFO|linux-gnu|/bin/bash|5.2');
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ os: 'linux', shell: 'bash' });
  });

  it('keeps the command result when the probe fails, and stores nothing', async () => {
    installFakeSsh(`for last in "$@"; do :; done\ncase "$last" in *OSTYPE*) exit 1 ;; *) printf 'hello\\n' ;; esac`);
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('hello');
    expect(hostInfoFiles()).toHaveLength(0);
  });

  it('keeps the command result when the probe exits 255 without an ssh diagnostic', async () => {
    installFakeSsh(
      `for last in "$@"; do :; done\ncase "$last" in *OSTYPE*) printf 'probe failed\\n' >&2; exit 255 ;; *omc-ps*) exit 1 ;; *) printf 'hello\\n' ;; esac`,
    );
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('hello');
    expect(hostInfoFiles()).toHaveLength(0);
  });

  it('marks a project host with [project] and lists at most 20 hosts, then counts the rest', () => {
    writeUserHosts(Array.from({ length: 20 }, (_, index) => ({ name: `user-${index}`, host: `u${index}.example.com` })));
    writeProjectHosts(Array.from({ length: 5 }, (_, index) => ({ name: `proj-${index}`, host: `p${index}.example.com` })));
    const description = sshExec.describe?.() ?? '';
    expect(hostLines(description)).toHaveLength(20);
    expect(description).toContain('5 more hosts');
    expect(description).not.toContain('proj-0');
    writeUserHosts([{ name: 'shared', host: 'a.example.com' }]);
    writeProjectHosts([{ name: 'shared-project', host: 'b.example.com' }]);
    expect(sshExec.describe?.() ?? '').toContain('- shared-project (b.example.com) | unknown [project]');
  });

  it('keeps the description within 4096 characters and frames the host list once', () => {
    writeUserHosts(
      Array.from({ length: 20 }, (_, index) => ({ name: `n${index}`, host: `${'h'.repeat(200)}${index}.example.com` })),
    );
    const description = sshExec.describe?.() ?? '';
    expect(description.length).toBeLessThanOrEqual(4096);
    expect(description.split('--- END UNTRUSTED CLI RESPONSE ---')).toHaveLength(2);
    expect(description).toContain('Host keys are checked strictly');
  });

  it('quotes the remote working directory for a POSIX shell on a Windows host', async () => {
    installProbingSsh('OMC_HOSTINFO|msys|/usr/bin/bash|5.2');
    await sshExec.handler({ host: 'prod', command: 'ls' });
    expect(hostLines(sshExec.describe?.() ?? '')).toEqual(['- prod (example.com) | windows/bash']);
    installFakeSsh('exit 0');
    await sshExec.handler({ host: 'prod', command: 'ls', cwd: '/c/work dir' });
    expect(argv().at(-1)).toBe("cd -- '/c/work dir' || exit; ls");
  });

  it('sets the working directory with Set-Location for a PowerShell host', async () => {
    storeHostInfo({ os: 'windows', shell: 'powershell' });
    installFakeSsh('exit 0');
    await sshExec.handler({ host: 'prod', command: 'dir', cwd: "C:\\my'dir" });
    expect(argv().at(-1)).toBe("Set-Location -Path 'C:\\my''dir' -ErrorAction Stop; if (-not $?) { exit 1 }; dir");
  });

  it('quotes the remote working directory for cmd on a Windows host', async () => {
    installProbingSsh('OMC_HOSTINFO|%OS%|%COMSPEC%|');
    await sshExec.handler({ host: 'prod', command: 'dir' });
    expect(hostLines(sshExec.describe?.() ?? '')).toEqual(['- prod (example.com) | windows/cmd']);
    installFakeSsh('exit 0');
    await sshExec.handler({ host: 'prod', command: 'dir', cwd: 'C:\\my dir' });
    expect(argv().at(-1)).toBe('cd /d "C:\\my dir" || exit 1 & dir');
  });

  it('reads a cmd probe whose echo output keeps its quotes', async () => {
    installProbingSsh('"OMC_HOSTINFO|Windows_NT|C:\\Windows\\system32\\cmd.exe|"');
    await sshExec.handler({ host: 'prod', command: 'dir' });
    expect(hostLines(sshExec.describe?.() ?? '')).toEqual(['- prod (example.com) | windows/cmd']);
    installFakeSsh('exit 0');
    await sshExec.handler({ host: 'prod', command: 'dir', cwd: 'C:\\my dir' });
    expect(argv().at(-1)).toBe('cd /d "C:\\my dir" || exit 1 & dir');
  });

  it('doubles the double quote in a cmd working directory', async () => {
    installProbingSsh('OMC_HOSTINFO|%OS%|%COMSPEC%|');
    await sshExec.handler({ host: 'prod', command: 'dir' });
    installFakeSsh('exit 0');
    await sshExec.handler({ host: 'prod', command: 'dir', cwd: 'a"b' });
    expect(argv().at(-1)).toBe('cd /d "a""b" || exit 1 & dir');
  });
});
