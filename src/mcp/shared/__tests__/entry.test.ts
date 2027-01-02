import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCurrentProcessStartTime } from '../../../tools/python-repl/session-lock.js';
import { connect } from '../bridge.js';
import { resolveSharedDefinition } from '../definition.js';
import { runSharedMcpCli } from '../entry.js';
import type * as Host from '../host.js';
import { openSharedSocket } from '../host.js';
import { SharedMcpServer, type SharedSessionStreams } from '../server.js';

const config = vi.hoisted(() => ({ root: '' }));

vi.mock('../../../utils/paths.js', () => ({
  getGlobalOmcConfigRoot: () => config.root,
  getGlobalOmcStatePath: (...segments: string[]) => [config.root, 'state', ...segments].join('/'),
}));

vi.mock('../../../tools/python-repl/session-lock.js', () => ({
  getCurrentProcessStartTime: vi.fn(async () => undefined),
}));

vi.mock('../bridge.js', () => ({
  connect: vi.fn(async () => undefined),
}));

vi.mock('../definition.js', () => ({
  resolveSharedDefinition: vi.fn((_name: string, definition: { command: string; args?: string[]; cwd?: string }) => ({
    program: definition.command,
    args: definition.args ?? [],
    cwd: definition.cwd ?? '/',
    env: {},
    fingerprintEnv: {},
  })),
}));

vi.mock('../host.js', () => ({
  MCP_SHARED_PROTOCOL_VERSION: 1,
  SHARED_STATUS_OP: 'status',
  WINDOWS_UNSUPPORTED_MESSAGE: 'Shared MCP servers are not available on Windows.',
  loadSharedKey: vi.fn(() => Buffer.alloc(32)),
  openSharedSocket: vi.fn(async () => undefined),
}));

vi.mock('../server.js', () => ({
  SharedMcpServer: vi.fn(),
}));

const LINEAR = {
  original: { claude: { command: 'npx', args: ['-y', 'x'], cwd: '/srv' }, registry: null },
  places: ['claude'],
  pass_env: ['API_KEY'],
  shared_at: '2026-12-31T00:00:00.000Z',
};

function streamsFor(stdin: Readable): { io: { stdin: Readable; stdout: Writable; stderr: Writable }; stderr: () => string } {
  let stderr = '';
  const io = {
    stdin,
    stdout: new PassThrough(),
    stderr: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        stderr += chunk.toString('utf8');
        callback();
      },
    }),
  };
  return { io, stderr: () => stderr };
}

function writeRegistry(servers: Record<string, unknown>): void {
  writeFileSync(join(config.root, 'shared-mcp.json'), JSON.stringify({ version: 1, servers }));
}

/** Answers the first request of the first session, then ends that session, as a shared server does for one call. */
async function answerFirstRequest(sessions: AsyncIterable<SharedSessionStreams>): Promise<void> {
  for await (const session of sessions) {
    await new Promise<void>((resolve) => {
      session.input.once('data', (chunk: Buffer) => {
        const request = JSON.parse(chunk.toString('utf8')) as { id: number };
        session.output.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} })}\n`);
        resolve();
      });
    });
    session.output.end();
    return;
  }
}

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000 && !condition(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!condition()) throw new Error('condition not met in time');
}

/** Records every session the server takes from its source, as the shared server does. */
function collectSessions(sessions: AsyncIterable<SharedSessionStreams>, seen: SharedSessionStreams[]): void {
  void (async () => {
    for await (const session of sessions) seen.push(session);
  })();
}

interface StatusServer {
  socketPath: string;
  /** Sessions the server took. A status query must leave this empty. */
  seen: SharedSessionStreams[];
  serving: Promise<number>;
  /** Lets `serve` end. */
  release: () => void;
}

/** Runs `serve` with a server that reports two sessions and an oldest call accepted at 1234 ms. */
async function startStatusServer(): Promise<StatusServer> {
  const seen: SharedSessionStreams[] = [];
  let finish: () => void = () => undefined;
  vi.mocked(SharedMcpServer).mockImplementationOnce(function (options) {
    collectSessions(options.sessions, seen);
    return {
      run: () =>
        new Promise<void>((resolve) => {
          finish = () => resolve();
        }),
      stop: () => undefined,
      status: () => ({ sessions: 2, oldestCallAt: 1234 }),
    } as unknown as SharedMcpServer;
  });
  const socketPath = join(config.root, 'x.sock');
  const pidPath = join(config.root, 'x.pid');
  const definition = JSON.stringify({ name: 'linear', program: 'npx', args: [], cwd: config.root, env: {} });
  const { io } = streamsFor(Readable.from([definition]));
  const serving = runSharedMcpCli(['serve', '--socket', socketPath, '--pid', pidPath], io);
  await waitUntil(() => existsSync(socketPath));
  return { socketPath, seen, serving, release: () => finish() };
}

function connectClient(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    client.once('connect', () => resolve(client));
    client.once('error', reject);
  });
}

function pathsOf(socketPath: string): Host.SharedPaths {
  return { dir: config.root, parents: [], socketPath, pidPath: join(config.root, 'x.pid') };
}

/** The real client: `vi.mock` above replaces host.js for these tests, so it is loaded unmocked here. */
async function realHost(): Promise<typeof Host> {
  return vi.importActual<typeof Host>('../host.js');
}

/** The first newline-terminated line the socket receives. */
function readLine(socket: net.Socket): Promise<string> {
  return new Promise((resolve) => {
    let buffered = '';
    const onData = (chunk: Buffer): void => {
      buffered += chunk.toString('utf8');
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      socket.off('data', onData);
      resolve(buffered.slice(0, newline));
    };
    socket.on('data', onData);
  });
}

beforeEach(() => {
  config.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-shared-entry-')));
  vi.clearAllMocks();
});

afterEach(() => {
  rmSync(config.root, { recursive: true, force: true });
});

describe('omc-mcp-shared command line', () => {
  describe.skipIf(process.platform === 'win32')('on a platform with Unix sockets', () => {
    it('refuses bad arguments with a usage message and exit code 2', async () => {
      const badArgv = [
        [],
        ['connect'],
        ['connect', 'linear', 'extra'],
        ['connect', '../escape'],
        ['serve'],
        ['serve', '--socket', 'relative.sock', '--pid', '/run/x.pid'],
        ['serve', '--socket', '/run/x.sock', '--pid', '/run/x.sock'],
        ['frobnicate'],
      ];
      for (const argv of badArgv) {
        const { io, stderr } = streamsFor(new PassThrough());
        expect(await runSharedMcpCli(argv, io), JSON.stringify(argv)).toBe(2);
        expect(stderr()).toContain('Usage: omc-mcp-shared');
      }
      expect(connect).not.toHaveBeenCalled();
      expect(SharedMcpServer).not.toHaveBeenCalled();
    });

    it('answers an unknown server name without starting a bridge', async () => {
      writeRegistry({ linear: LINEAR });
      const { io, stderr } = streamsFor(new PassThrough());
      expect(await runSharedMcpCli(['connect', 'missing'], io)).toBe(1);
      expect(stderr()).toBe('Unknown shared MCP server "missing".\n');
      expect(connect).not.toHaveBeenCalled();
    });

    it('answers an unknown server name when there is no registry at all', async () => {
      const { io, stderr } = streamsFor(new PassThrough());
      expect(await runSharedMcpCli(['connect', 'linear'], io)).toBe(1);
      expect(stderr()).toBe('Unknown shared MCP server "linear".\n');
      expect(connect).not.toHaveBeenCalled();
    });

    it('serve rejects a bad definition on stdin before it listens', async () => {
      const socketPath = join(config.root, 'x.sock');
      const pidPath = join(config.root, 'x.pid');
      const badDefinitions = [
        'not json',
        JSON.stringify({ name: 'linear', program: '', args: [], cwd: config.root, env: {} }),
        JSON.stringify({ name: '../linear', program: 'npx', args: [], cwd: config.root, env: {} }),
        JSON.stringify({ name: 'linear', program: 'npx', args: [], cwd: 'relative', env: {} }),
        JSON.stringify({ name: 'linear', program: 'npx', args: [1], cwd: config.root, env: {} }),
        JSON.stringify({ name: 'linear', program: 'npx', args: [], cwd: config.root, env: { KEY: 1 } }),
      ];
      for (const definition of badDefinitions) {
        const { io, stderr } = streamsFor(Readable.from([definition]));
        expect(await runSharedMcpCli(['serve', '--socket', socketPath, '--pid', pidPath], io)).toBe(1);
        expect(stderr()).toBe('Invalid shared MCP definition on stdin.\n');
      }
      expect(SharedMcpServer).not.toHaveBeenCalled();
      expect(existsSync(socketPath)).toBe(false);
      expect(existsSync(pidPath)).toBe(false);
    });

    it('connect hands the registry definition and the shared target to the bridge', async () => {
      writeRegistry({ linear: LINEAR });
      const stdin = new PassThrough();
      const { io, stderr } = streamsFor(stdin);

      expect(await runSharedMcpCli(['connect', 'linear'], io)).toBe(0);
      expect(stderr()).toBe('');

      expect(resolveSharedDefinition).toHaveBeenCalledWith('linear', {
        command: 'npx',
        args: ['-y', 'x'],
        env: {},
        cwd: '/srv',
        passEnv: ['API_KEY'],
      });
      const options = vi.mocked(connect).mock.calls[0][0];
      expect(options.name).toBe('linear');
      expect(options.input).toBe(stdin);
      expect(options.output).toBe(io.stdout);

      await options.open(() => undefined);
      expect(openSharedSocket).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'linear',
          key: expect.any(Buffer),
          definition: expect.objectContaining({ program: 'npx', args: ['-y', 'x'], cwd: '/srv' }),
        }),
        { entryPath: expect.any(String) },
      );
    });

    it('connect exits with code 1 and the bridge message when the bridge refuses', async () => {
      writeRegistry({ linear: LINEAR });
      const message = 'The shared MCP process speaks another version. Run omc mcp shared restart linear.';
      vi.mocked(connect).mockRejectedValueOnce(new Error(message));
      const { io, stderr } = streamsFor(new PassThrough());

      expect(await runSharedMcpCli(['connect', 'linear'], io)).toBe(1);
      expect(stderr()).toBe(`${message}\n`);
    });

    it('answers the first request of a bridge that connects right after the socket appears, even when the start is slow', async () => {
      vi.mocked(getCurrentProcessStartTime).mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return 4242;
      });
      vi.mocked(SharedMcpServer).mockImplementationOnce(function (options) {
        return { run: () => answerFirstRequest(options.sessions), stop: () => undefined } as unknown as SharedMcpServer;
      });
      const socketPath = join(config.root, 'x.sock');
      const pidPath = join(config.root, 'x.pid');
      const definition = JSON.stringify({ name: 'linear', program: 'npx', args: [], cwd: config.root, env: {} });
      const { io } = streamsFor(Readable.from([definition]));

      const serving = runSharedMcpCli(['serve', '--socket', socketPath, '--pid', pidPath], io);
      await waitUntil(() => existsSync(socketPath));
      const client = net.createConnection(socketPath);
      await new Promise<void>((resolve, reject) => {
        client.once('connect', () => resolve());
        client.once('error', reject);
      });
      client.write(`${JSON.stringify({ omc_shared: 1, server: 'linear' })}\n`);
      expect(await readLine(client)).toBe('{"ok":true}');
      client.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
      expect(JSON.parse(await readLine(client))).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

      expect(await serving).toBe(0);
      expect(existsSync(socketPath)).toBe(false);
      expect(existsSync(pidPath)).toBe(false);
      client.destroy();
    });

    it('answers a status query with one line of status and opens no session', async () => {
      const server = await startStatusServer();
      const client = await connectClient(server.socketPath);
      client.write(`${JSON.stringify({ omc_shared: 1, op: 'status' })}\n`);
      expect(JSON.parse(await readLine(client))).toEqual({ ok: true, pid: process.pid, sessions: 2, oldest_call_at: 1234, name: 'linear' });
      client.destroy();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server.seen).toHaveLength(0);
      server.release();
      expect(await server.serving).toBe(0);
    });

    it('readSharedStatus reads the status of a running server and opens no session', async () => {
      const { readSharedStatus } = await realHost();
      const server = await startStatusServer();
      expect(await readSharedStatus(pathsOf(server.socketPath))).toEqual({
        ok: true,
        pid: process.pid,
        sessions: 2,
        oldest_call_at: 1234,
        name: 'linear',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server.seen).toHaveLength(0);
      server.release();
      expect(await server.serving).toBe(0);
    });

    it('readSharedStatus resolves null when no socket exists, and creates nothing', async () => {
      const { readSharedStatus } = await realHost();
      const socketPath = join(config.root, 'absent.sock');
      expect(await readSharedStatus(pathsOf(socketPath))).toBeNull();
      expect(existsSync(socketPath)).toBe(false);
    });

    it('readSharedStatus resolves null when the socket path is a leftover file', async () => {
      const { readSharedStatus } = await realHost();
      const socketPath = join(config.root, 'stale.sock');
      writeFileSync(socketPath, '');
      expect(await readSharedStatus(pathsOf(socketPath))).toBeNull();
    });

    it('readSharedStatus resolves null when a listener accepts and never answers', async () => {
      const { readSharedStatus } = await realHost();
      const socketPath = join(config.root, 'silent.sock');
      const silent = net.createServer((socket) => {
        socket.on('error', () => undefined);
      });
      await new Promise<void>((resolve) => silent.listen(socketPath, () => resolve()));
      try {
        expect(await readSharedStatus(pathsOf(socketPath))).toBeNull();
      } finally {
        silent.close();
      }
    }, 15_000);
  });

  it('refuses both commands on Windows with exit code 1', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const argvs = [
        ['connect', 'linear'],
        ['serve', '--socket', join(config.root, 'x.sock'), '--pid', join(config.root, 'x.pid')],
      ];
      for (const argv of argvs) {
        const { io, stderr } = streamsFor(new PassThrough());
        expect(await runSharedMcpCli(argv, io), JSON.stringify(argv)).toBe(1);
        expect(stderr()).toBe('Shared MCP servers are not available on Windows.\n');
      }
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
    expect(connect).not.toHaveBeenCalled();
    expect(SharedMcpServer).not.toHaveBeenCalled();
  });
});
