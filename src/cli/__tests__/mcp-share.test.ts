/**
 * Tests of `omc mcp share`, `unshare` and `shared`. Every file they touch lives under a temporary root: HOME, USERPROFILE,
 * OMC_HOME, XDG_RUNTIME_DIR, the Claude and Codex config paths and PATH all point into it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncUnifiedMcpRegistryTargets } from '../../installer/mcp-registry.js';
import { MCP_SHARED_PROTOCOL_VERSION, WINDOWS_UNSUPPORTED_MESSAGE, resolveSharedPaths } from '../../mcp/shared/host.js';
import { runMcpShare, runMcpSharedList, runMcpSharedRestart, runMcpUnshare } from '../commands/mcp-share.js';

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'XDG_RUNTIME_DIR',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_MCP_CONFIG_PATH',
  'OMC_MCP_REGISTRY_PATH',
  'CODEX_HOME',
  'PATH',
  'OMC_MCP_LIST_RECORD',
] as const;
const POSIX = process.platform !== 'win32';
const LINEAR = { command: 'npx', args: ['-y', 'linear-mcp'], cwd: '/work/app', env: { LINEAR_TOKEN: 'token-a' }, timeout: 30 };
const LINEAR_BRIDGE = { command: 'omc-mcp-shared', args: ['connect', 'linear'], timeout: 30 };
const SHARED_SOCKET = 'a'.repeat(12);

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!POSIX)('omc mcp share, unshare and shared', () => {
  let root: string;
  let savedEnv: Record<string, string | undefined>;
  let logs: string[];
  let errors: string[];
  const servers: net.Server[] = [];
  const children: ChildProcess[] = [];

  const claudePath = (): string => join(root, '.claude.json');
  const registryPath = (): string => join(root, 'omc', 'mcp-registry.json');
  const sharedPath = (): string => join(root, 'omc', 'shared-mcp.json');
  const codexPath = (): string => join(root, '.codex', 'config.toml');
  const claudeServers = (): Record<string, unknown> => (readJson(claudePath()).mcpServers ?? {}) as Record<string, unknown>;
  const sharedDir = (): string => resolveSharedPaths('0'.repeat(12)).dir;

  function share(name: string, passEnv?: string[]): Promise<number> {
    return runMcpShare(name, { yes: true, passEnv });
  }

  function sleeper(): number {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(child);
    return child.pid as number;
  }

  /**
   * A stand-in for a shared process: it answers the bridge handshake for `name` and the status query, as the real one does.
   * `onProbe` runs before each handshake is answered, so a test can change a file while unshare is between its checks.
   * `statusName` is the name the status reports; without it the process is an older one that reports no name.
   */
  async function startFakeShared(
    name: string,
    pid: number,
    onProbe?: () => void,
    statusName?: string,
  ): Promise<{ socketPath: string; pidPath: string }> {
    mkdirSync(sharedDir(), { recursive: true, mode: 0o700 });
    const socketPath = join(sharedDir(), `${SHARED_SOCKET}.sock`);
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const newline = buffer.indexOf('\n');
        if (newline === -1) return;
        const request = JSON.parse(buffer.slice(0, newline)) as { op?: string; server?: string };
        if (request.op !== 'status') onProbe?.();
        const reply = request.op === 'status'
          ? { ok: true, pid, sessions: 0, oldest_call_at: null, ...(statusName === undefined ? {} : { name: statusName }) }
          : { ok: request.server === name };
        socket.end(`${JSON.stringify(reply)}\n`);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
    servers.push(server);
    return { socketPath, pidPath: join(sharedDir(), `${SHARED_SOCKET}.pid`) };
  }

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-mcp-share-')));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.OMC_HOME = join(root, 'omc');
    process.env.XDG_RUNTIME_DIR = join(root, 'run');
    mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
    process.env.CLAUDE_MCP_CONFIG_PATH = claudePath();
    process.env.OMC_MCP_REGISTRY_PATH = registryPath();
    process.env.CODEX_HOME = join(root, '.codex');
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.OMC_MCP_LIST_RECORD;
    // The bridge binary the share command looks for on PATH: an executable file in the temporary root.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'omc-mcp-shared'), '#!/bin/sh\n', { mode: 0o755 });
    process.env.PATH = bin;
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    for (const child of children.splice(0)) child.kill('SIGKILL');
    rmSync(sharedDir(), { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('shares a Claude-only server, keeps its original entry, and unshare restores every field', async () => {
    const original = { theme: 'dark', mcpServers: { linear: LINEAR } };
    writeJson(claudePath(), original);

    expect(await share('linear', ['LINEAR_REGION'])).toBe(0);

    expect(claudeServers().linear).toEqual(LINEAR_BRIDGE);
    const record = readJson(sharedPath()).servers as Record<string, Record<string, unknown>>;
    expect(record.linear).toEqual({ original: { claude: LINEAR }, places: ['claude'], pass_env: ['LINEAR_REGION'] });
    if (POSIX) expect(statSync(sharedPath()).mode & 0o777).toBe(0o600);

    expect(await runMcpUnshare('linear')).toBe(0);

    expect(readJson(claudePath())).toEqual(original);
    expect((readJson(sharedPath()).servers as Record<string, unknown>).linear).toBeUndefined();
  });

  it('leaves the OMC registry and the Codex config alone when the server is only in the Claude config', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });

    expect(await share('linear')).toBe(0);
    expect(await runMcpUnshare('linear')).toBe(0);

    expect(existsSync(registryPath())).toBe(false);
    expect(existsSync(codexPath())).toBe(false);
  });

  it('refuses a registry server whose Claude copy has a field the registry cannot keep, and changes no file', async () => {
    writeJson(registryPath(), { acme: { command: 'acme', args: ['serve'] } });
    writeJson(claudePath(), { mcpServers: { acme: { command: 'acme', args: ['serve'], cwd: '/work' } } });
    const registryBefore = readFileSync(registryPath(), 'utf8');
    const claudeBefore = readFileSync(claudePath(), 'utf8');

    expect(await share('acme')).toBe(1);

    expect(errors.join('\n')).toContain('has the field "cwd"');
    expect(readFileSync(registryPath(), 'utf8')).toBe(registryBefore);
    expect(readFileSync(claudePath(), 'utf8')).toBe(claudeBefore);
    expect(existsSync(sharedPath())).toBe(false);
  });

  it('refuses a server with a url and changes no file', async () => {
    writeJson(claudePath(), { mcpServers: { remote: { type: 'http', url: 'https://example.com/mcp' } } });
    const before = readFileSync(claudePath(), 'utf8');

    expect(await share('remote')).toBe(1);

    expect(errors.join('\n')).toContain('Only stdio servers can be shared.');
    expect(readFileSync(claudePath(), 'utf8')).toBe(before);
    expect(existsSync(sharedPath())).toBe(false);
  });

  it.each([
    ['plain', '${CLAUDE_PROJECT_DIR}'],
    ['with a default', '${CLAUDE_PROJECT_DIR:-.}'],
  ])('refuses a server whose argument uses the project directory variable (%s) and changes no file', async (_form, value) => {
    writeJson(claudePath(), { mcpServers: { linear: { ...LINEAR, args: ['-y', 'linear-mcp', value] } } });
    const before = readFileSync(claudePath(), 'utf8');

    expect(await share('linear')).toBe(1);

    expect(errors.join('\n')).toContain('which resolves only in its own project');
    expect(readFileSync(claudePath(), 'utf8')).toBe(before);
    expect(existsSync(sharedPath())).toBe(false);
  });

  it('refuses a second share of the same server', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });
    expect(await share('linear')).toBe(0);

    expect(await share('linear')).toBe(1);

    expect(errors.join('\n')).toContain('"linear" is already shared');
  });

  it('refuses when omc-mcp-shared is not on PATH', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });
    process.env.PATH = join(root, 'empty');
    mkdirSync(process.env.PATH);

    expect(await share('linear')).toBe(1);

    expect(errors.join('\n')).toContain('omc-mcp-shared was not found on PATH.');
    expect(claudeServers().linear).toEqual(LINEAR);
  });

  it('asks before sharing and changes nothing when the answer is no', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });
    const confirm = vi.fn(async (_question: string) => false);

    expect(await runMcpShare('linear', {}, { confirm })).toBe(1);

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('"linear" will run once for all sessions.'));
    expect(claudeServers().linear).toEqual(LINEAR);
    expect(existsSync(sharedPath())).toBe(false);
  });

  it('shares a registry server through the registry, and unshare puts its registry entry back', async () => {
    writeJson(registryPath(), { acme: { command: 'acme', args: ['serve'], timeout: 30 } });

    expect(await share('acme')).toBe(0);
    expect(readJson(registryPath()).acme).toMatchObject({ command: 'omc-mcp-shared', args: ['connect', 'acme'] });
    expect(claudeServers().acme).toMatchObject({ command: 'omc-mcp-shared', args: ['connect', 'acme'] });

    expect(await runMcpUnshare('acme')).toBe(0);
    expect(readJson(registryPath()).acme).toMatchObject({ command: 'acme', args: ['serve'], timeout: 30 });
    expect(claudeServers().acme).toMatchObject({ command: 'acme', args: ['serve'] });
    expect((readJson(sharedPath()).servers as Record<string, unknown>).acme).toBeUndefined();
  });

  it('unshare restores a registry server whose entry a sync wrote without an empty headers object or dormant: false', async () => {
    writeJson(registryPath(), { acme: { command: 'acme', args: ['serve'], headers: {}, dormant: false } });
    expect(await share('acme')).toBe(0);

    expect(await runMcpUnshare('acme')).toBe(0);

    expect(errors.join('\n')).not.toContain('changed outside omc');
    expect(readJson(registryPath()).acme).toMatchObject({ command: 'acme', args: ['serve'] });
    expect((readJson(sharedPath()).servers as Record<string, unknown>).acme).toBeUndefined();
  });

  it('unshare puts back the Claude entry of a server that a later sync moved into the registry', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });
    expect(await share('linear')).toBe(0);
    syncUnifiedMcpRegistryTargets({});
    expect(readJson(registryPath()).linear).toEqual(LINEAR_BRIDGE);

    expect(await runMcpUnshare('linear')).toBe(0);

    expect(claudeServers().linear).toEqual(LINEAR);
    expect(readJson(registryPath()).linear).toBeUndefined();
    expect(errors.join('\n')).not.toContain('changed outside omc');
  });

  it('unshare restores the Claude copy that differed from the registry entry, and the registry entry as well', async () => {
    const registryEntry = { command: 'acme', args: ['serve'], env: { ACME_TOKEN: 'token-a' }, timeout: 30 };
    const claudeEntry = { command: 'acme', args: ['serve'], env: { ACME_TOKEN: 'token-b' }, timeout: 30 };
    writeJson(registryPath(), { acme: registryEntry });
    writeJson(claudePath(), { mcpServers: { acme: claudeEntry } });

    expect(await share('acme')).toBe(0);
    syncUnifiedMcpRegistryTargets({});
    expect(await runMcpUnshare('acme')).toBe(0);

    expect(readJson(registryPath()).acme).toEqual(registryEntry);
    expect(claudeServers().acme).toEqual(claudeEntry);

    // The next sync keeps the registry entry; the Claude copy that differed is overwritten by it.
    syncUnifiedMcpRegistryTargets({});
    expect(readJson(registryPath()).acme).toEqual(registryEntry);
    expect(claudeServers().acme).toEqual(registryEntry);
  });

  it('a sync after unshare keeps a Claude change that no sync had recorded before share', async () => {
    const registryEntry = { command: 'acme', args: ['serve'], env: { ACME_TOKEN: 'token-a' }, timeout: 30 };
    const claudeEntry = { command: 'acme', args: ['serve'], env: { ACME_TOKEN: 'token-b' }, timeout: 30 };
    writeJson(registryPath(), { acme: registryEntry });
    writeJson(claudePath(), { mcpServers: { acme: registryEntry } });
    syncUnifiedMcpRegistryTargets({});
    writeJson(claudePath(), { mcpServers: { acme: claudeEntry } });

    expect(await share('acme')).toBe(0);
    expect(await runMcpUnshare('acme')).toBe(0);
    expect(claudeServers().acme).toEqual(claudeEntry);

    syncUnifiedMcpRegistryTargets({});

    expect(readJson(registryPath()).acme).toEqual(claudeEntry);
    expect(claudeServers().acme).toEqual(claudeEntry);
  });

  it('unshare leaves the entry and its definition when the entry was changed outside omc', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });
    expect(await share('linear')).toBe(0);
    writeJson(claudePath(), { mcpServers: { linear: { command: 'other' } } });

    expect(await runMcpUnshare('linear')).toBe(1);

    expect(errors.join('\n')).toContain('The entry was changed outside omc; it was left as it is.');
    expect(claudeServers().linear).toEqual({ command: 'other' });
    expect((readJson(sharedPath()).servers as Record<string, Record<string, unknown>>).linear).toBeDefined();
  });

  it('unshare keeps a Claude entry changed while it runs, and reports it', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });
    expect(await share('linear')).toBe(0);
    const edited = { command: 'edited-by-user', args: ['serve'] };
    await startFakeShared('linear', sleeper(), () => writeJson(claudePath(), { mcpServers: { linear: edited } }));

    expect(await runMcpUnshare('linear')).toBe(1);

    expect(errors.join('\n')).toContain('The entry was changed outside omc; it was left as it is.');
    expect(claudeServers().linear).toEqual(edited);
    expect((readJson(sharedPath()).servers as Record<string, Record<string, unknown>>).linear).toBeDefined();
  });

  it('share reads shared-mcp.json again after the question, so a server shared meanwhile stays shared', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR, github: { command: 'npx', args: ['-y', 'github-mcp'], timeout: 30 } } });
    const confirm = async (): Promise<boolean> => {
      expect(await runMcpShare('github', { yes: true })).toBe(0);
      return true;
    };

    expect(await runMcpShare('linear', {}, { confirm })).toBe(0);

    expect(Object.keys(readJson(sharedPath()).servers as Record<string, unknown>).sort()).toEqual(['github', 'linear']);
  });

  it('unshare leaves a bridge entry edited outside omc, even when the edit changed no launch field', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });
    expect(await share('linear')).toBe(0);
    writeJson(claudePath(), { mcpServers: { linear: { ...LINEAR_BRIDGE, timeout: 300 } } });

    expect(await runMcpUnshare('linear')).toBe(1);

    expect(errors.join('\n')).toContain('The entry was changed outside omc; it was left as it is.');
    expect(claudeServers().linear).toEqual({ ...LINEAR_BRIDGE, timeout: 300 });
    expect((readJson(sharedPath()).servers as Record<string, Record<string, unknown>>).linear).toBeDefined();
  });

  it('unshare leaves a bridge entry whose field outside the registry was edited outside omc', async () => {
    writeJson(claudePath(), { mcpServers: { linear: { ...LINEAR, oauth: { clientId: 'client-a' } } } });
    expect(await share('linear')).toBe(0);
    writeJson(claudePath(), { mcpServers: { linear: { ...LINEAR_BRIDGE, oauth: { clientId: 'client-b' } } } });

    expect(await runMcpUnshare('linear')).toBe(1);

    expect(errors.join('\n')).toContain('The entry was changed outside omc; it was left as it is.');
    expect(claudeServers().linear).toEqual({ ...LINEAR_BRIDGE, oauth: { clientId: 'client-b' } });
  });

  it('unshare does not signal a process whose start time differs from its pid record', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });
    expect(await share('linear')).toBe(0);
    const pid = sleeper();
    const fake = await startFakeShared('linear', pid);
    writeFileSync(fake.pidPath, JSON.stringify({ pid, startTime: 1, protocol: MCP_SHARED_PROTOCOL_VERSION, socketPath: fake.socketPath }));

    expect(await runMcpUnshare('linear')).toBe(0);

    expect(isRunning(pid)).toBe(true);
    expect(readJson(claudePath())).toEqual({ mcpServers: { linear: LINEAR } });
  });

  it('shared lists the process that answers for a shared server, with its pid and sessions', async () => {
    writeJson(claudePath(), { mcpServers: { linear: LINEAR } });
    expect(await share('linear')).toBe(0);
    const pid = sleeper();
    const fake = await startFakeShared('linear', pid);
    writeFileSync(fake.pidPath, JSON.stringify({ pid, protocol: MCP_SHARED_PROTOCOL_VERSION, socketPath: fake.socketPath }));
    logs.length = 0;

    expect(await runMcpSharedList({ json: true })).toBe(0);

    const rows = JSON.parse(logs.join('\n')) as Array<Record<string, unknown>>;
    expect(rows).toEqual([expect.objectContaining({ name: 'linear', state: 'running', pid, sessions: 0, oldest_call_at: null })]);
  });

  it('shared takes the name from the status when no configured name answers the socket', async () => {
    const pid = sleeper();
    const fake = await startFakeShared('linear', pid, undefined, 'linear');
    writeFileSync(fake.pidPath, JSON.stringify({ pid, protocol: MCP_SHARED_PROTOCOL_VERSION, socketPath: fake.socketPath }));

    expect(await runMcpSharedList({ json: true })).toBe(0);

    const rows = JSON.parse(logs.join('\n')) as Array<Record<string, unknown>>;
    expect(rows).toEqual([expect.objectContaining({ name: 'linear', state: 'running', pid })]);
    expect(rows[0].log).toEqual(expect.stringContaining('linear.log'));
  });

  it('shared drops a status name that is not a valid name, and prints no control character', async () => {
    const pid = sleeper();
    const fake = await startFakeShared('linear', pid, undefined, 'li\u001b[31mnk');
    writeFileSync(fake.pidPath, JSON.stringify({ pid, protocol: MCP_SHARED_PROTOCOL_VERSION, socketPath: fake.socketPath }));

    expect(await runMcpSharedList({ json: true })).toBe(0);
    const rows = JSON.parse(logs.join('\n')) as Array<Record<string, unknown>>;
    expect(rows).toEqual([expect.objectContaining({ name: null, state: 'running', pid, log: null })]);

    logs.length = 0;
    expect(await runMcpSharedList({})).toBe(0);
    expect(logs.join('\n')).toContain('-  running');
    expect(logs.join('\n')).not.toContain('\u001b');
  });

  it('shared lists an older process that reports no name, with no name and no log path', async () => {
    const pid = sleeper();
    const fake = await startFakeShared('linear', pid);
    writeFileSync(fake.pidPath, JSON.stringify({ pid, protocol: MCP_SHARED_PROTOCOL_VERSION, socketPath: fake.socketPath }));

    expect(await runMcpSharedList({ json: true })).toBe(0);

    const rows = JSON.parse(logs.join('\n')) as Array<Record<string, unknown>>;
    expect(rows).toEqual([expect.objectContaining({ name: null, state: 'running', pid, sessions: 0, log: null })]);
  });

  it('shared restart refuses a name that is not shared', async () => {
    expect(await runMcpSharedRestart('linear')).toBe(1);

    expect(errors.join('\n')).toContain('"linear" is not shared.');
  });
});

describe('omc mcp share, unshare and shared on Windows', () => {
  it('refuses every command with the fixed message and runs nothing', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(await runMcpShare('linear', { yes: true })).toBe(1);
      expect(await runMcpUnshare('linear')).toBe(1);
      expect(await runMcpSharedList({})).toBe(1);
      expect(await runMcpSharedRestart('linear')).toBe(1);
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
      spy.mockRestore();
    }
    expect(errors).toEqual([WINDOWS_UNSUPPORTED_MESSAGE, WINDOWS_UNSUPPORTED_MESSAGE, WINDOWS_UNSUPPORTED_MESSAGE, WINDOWS_UNSUPPORTED_MESSAGE]);
  });
});
