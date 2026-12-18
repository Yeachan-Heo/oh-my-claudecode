/**
 * ssh_exec with a fake ssh on PATH: the argument list, the host lookup, the exit code and timeout handling, the host
 * key advice, and the rule that the user registry decides the target of a name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { delimiter, join } from 'path';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { buildOptInTools } from '../opt-in-tools.js';
import { sshTools } from '../ssh-tools.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type SshTool = { name: string; annotations?: Record<string, boolean>; handler: (args: unknown) => Promise<ToolResult> };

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

describe.skipIf(!posix)('ssh_exec with a fake ssh', () => {
  it('passes BatchMode, ConnectTimeout, the host options and -- before the target, never StrictHostKeyChecking', async () => {
    installFakeSsh('printf "hello\\n"');
    const result = await sshExec.handler({ host: 'prod', command: 'uptime' });
    expect(result.isError).toBeFalsy();
    const args = argv();
    expect(args).toEqual(expect.arrayContaining(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', '2222']));
    expect(args).toEqual(expect.arrayContaining(['-i', join(root, 'id_test')]));
    const separator = args.indexOf('--');
    expect(separator).toBeGreaterThan(-1);
    expect(args[separator + 1]).toBe('deploy@example.com');
    expect(args[separator + 2]).toBe('uptime');
    expect(args.some((arg) => arg.includes('StrictHostKeyChecking'))).toBe(false);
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
    expect(argv().at(-1)).toBe("cd -- 'a'\\''b' && uptime");
  });

  it('kills the process at the timeout and returns isError', async () => {
    installFakeSsh('exec sleep 5');
    const started = Date.now();
    const result = await sshExec.handler({ host: 'prod', command: 'uptime', timeout: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('returns the remote exit code as a normal result, with the exit code line', async () => {
    installFakeSsh('echo boom; exit 3');
    const result = await sshExec.handler({ host: 'prod', command: 'false' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('boom');
    expect(result.content[0].text).toContain('exit code: 3');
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
    expect(result.content[0].text).toContain('omc ssh add --trust-host');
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
