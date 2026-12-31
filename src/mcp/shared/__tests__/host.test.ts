import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedDefinitionHash, type ResolvedSharedDefinition } from '../definition.js';
import {
  MCP_SHARED_PROTOCOL_VERSION,
  SharedMcpError,
  loadSharedKey,
  openSharedSocket,
  resolveSharedPaths,
  type SharedPaths,
  type SharedServeInput,
  type SharedTarget,
} from '../host.js';

const linkFault = vi.hoisted(() => {
  const state = { code: null as string | null, afterRead: null as (() => void) | null };
  const withLinkFault = async (importOriginal: () => Promise<Record<string, unknown>>) => {
    const actual = await importOriginal();
    const realLinkSync = actual.linkSync as (existing: string, path: string) => void;
    const realReadFileSync = actual.readFileSync as (...args: unknown[]) => unknown;
    return {
      ...actual,
      linkSync: (existing: string, path: string) => {
        if (state.code !== null) {
          throw Object.assign(new Error(`${state.code}: link refused, link '${path}'`), { code: state.code });
        }
        return realLinkSync(existing, path);
      },
      // Runs a hook once, after a read has returned its data: the next read then sees what the hook wrote.
      readFileSync: (...args: unknown[]) => {
        const data = realReadFileSync(...args);
        const hook = state.afterRead;
        state.afterRead = null;
        hook?.();
        return data;
      },
    };
  };
  return { state, withLinkFault };
});

vi.mock('node:fs', linkFault.withLinkFault);

const POSIX = process.platform !== 'win32';
const NAME = 'linear';
const OK_REPLY = '{"ok":true}';
const DEAD_PID = 2_147_483_646;
const uid = process.getuid?.() ?? 0;

let home: string;
const servers: net.Server[] = [];
const connections: net.Socket[] = [];
const socketPaths: string[] = [];
const ownDirs: string[] = [];

function definition(): ResolvedSharedDefinition {
  return { program: process.execPath, args: [], cwd: tmpdir(), env: {}, fingerprintEnv: {} };
}

function targetOf(): SharedTarget {
  return { name: NAME, definition: definition(), key: loadSharedKey() };
}

/** The socket and pid paths of this target. The directory is created as the real process would create it. */
function pathsOf(target: SharedTarget): SharedPaths {
  const paths = resolveSharedPaths(sharedDefinitionHash(target.key, target.name, target.definition));
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  return paths;
}

/** Stands in for a running shared process: it reads the bridge's first line into `seen` and answers with `reply`. */
function listenAt(socketPath: string, reply: string, seen: string[] = []): Promise<void> {
  const server = net.createServer((socket) => {
    connections.push(socket);
    let buffered = '';
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      seen.push(buffered.slice(0, newline));
      socket.write(`${reply}\n`);
    });
  });
  servers.push(server);
  socketPaths.push(socketPath);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'omc-shared-host-'));
  vi.stubEnv('OMC_HOME', home);
});

afterEach(() => {
  linkFault.state.code = null;
  linkFault.state.afterRead = null;
  for (const dir of ownDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const socket of connections.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) server.close();
  for (const socketPath of socketPaths.splice(0)) rmSync(socketPath, { force: true });
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe.skipIf(!POSIX)('shared MCP host', () => {
  describe('loadSharedKey', () => {
    it('creates a 32-byte key readable only by this user, then reuses it', () => {
      const key = loadSharedKey();

      expect(key.length).toBe(32);
      expect(statSync(join(home, 'mcp-shared.key')).mode & 0o777).toBe(0o600);
      expect(readdirSync(home)).toEqual(['mcp-shared.key']);
      expect(loadSharedKey().equals(key)).toBe(true);
    });

    it.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL'])(
      'creates the key where the filesystem refuses hard links (%s)',
      (code) => {
        linkFault.state.code = code;

        const key = loadSharedKey();

        expect(key.length).toBe(32);
        expect(statSync(join(home, 'mcp-shared.key')).mode & 0o777).toBe(0o600);
        expect(readdirSync(home)).toEqual(['mcp-shared.key']);
        expect(loadSharedKey().equals(key)).toBe(true);
      },
    );

    it('waits for a key file that a parallel process is still filling', () => {
      const keyPath = join(home, 'mcp-shared.key');
      const key = Buffer.alloc(32, 7);
      // The fallback creates the key file empty; the parallel process fills it right after this read has seen it empty.
      writeFileSync(keyPath, '');
      linkFault.state.afterRead = () => {
        writeFileSync(keyPath, key);
      };

      expect(loadSharedKey().equals(key)).toBe(true);
    });

    it('refuses a key file that stays empty', () => {
      writeFileSync(join(home, 'mcp-shared.key'), '');

      expect(() => loadSharedKey()).toThrow(SharedMcpError);
    });

    it('creates no key when the link fails for another reason', () => {
      linkFault.state.code = 'EIO';

      expect(() => loadSharedKey()).toThrow(/EIO/);
      expect(readdirSync(home)).toEqual([]);
    });

    it('refuses a key file of the wrong length instead of replacing it', () => {
      writeFileSync(join(home, 'mcp-shared.key'), Buffer.alloc(5));

      expect(() => loadSharedKey()).toThrow(SharedMcpError);
    });
  });

  describe('resolveSharedPaths', () => {
    it('keeps the socket under the per-user directory of this protocol version', () => {
      const paths = resolveSharedPaths('abc123def456');

      expect(paths.dir.endsWith(join(`mcp-shared-${uid}`, `v${MCP_SHARED_PROTOCOL_VERSION}`))).toBe(true);
      expect(paths.socketPath).toBe(join(paths.dir, 'abc123def456.sock'));
      expect(paths.pidPath).toBe(join(paths.dir, 'abc123def456.pid'));
    });

    it('moves a socket whose path is too long for a Unix socket to a short per-user location', () => {
      const long = join(home, 'r'.repeat(80), 's'.repeat(80));
      mkdirSync(long, { recursive: true, mode: 0o700 });
      chmodSync(long, 0o700);
      vi.stubEnv('XDG_RUNTIME_DIR', long);

      const paths = resolveSharedPaths('abc123def456');

      expect(Buffer.byteLength(paths.socketPath, 'utf8')).toBeLessThanOrEqual(100);
      expect(paths.socketPath.startsWith(join('/tmp', `omc-${uid}`))).toBe(true);
    });
  });

  describe('openSharedSocket', () => {
    it('starts one process for two bridges that name the same definition', async () => {
      const target = targetOf();
      const inputs: SharedServeInput[] = [];
      const spawn = vi.fn((paths: SharedPaths, input: SharedServeInput): void => {
        inputs.push(input);
        void listenAt(paths.socketPath, OK_REPLY);
      });

      const options = { entryPath: 'unused.cjs', spawn };
      const [first, second] = await Promise.all([
        openSharedSocket(target, options),
        openSharedSocket(target, options),
      ]);

      expect(spawn).toHaveBeenCalledTimes(1);
      expect(inputs[0]?.name).toBe(NAME);
      expect(inputs[0]?.program).toBe(process.execPath);
      first.destroy();
      second.destroy();
    });

    it('calls onStart just before it starts a process, and not when it attaches', async () => {
      const target = targetOf();
      const order: string[] = [];
      const onStart = vi.fn(() => {
        order.push('onStart');
      });
      const spawn = vi.fn((started: SharedPaths): void => {
        order.push('spawn');
        void listenAt(started.socketPath, OK_REPLY);
      });

      const started = await openSharedSocket(target, { entryPath: 'unused.cjs', spawn, onStart });
      expect(order).toEqual(['onStart', 'spawn']);

      const attached = await openSharedSocket(target, { entryPath: 'unused.cjs', spawn, onStart });
      expect(onStart).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledTimes(1);
      started.destroy();
      attached.destroy();
    });

    it('attaches to a running process without starting another, after the hello line', async () => {
      const target = targetOf();
      const paths = pathsOf(target);
      const seen: string[] = [];
      await listenAt(paths.socketPath, OK_REPLY, seen);
      const spawn = vi.fn();

      const socket = await openSharedSocket(target, { entryPath: 'unused.cjs', spawn });

      expect(spawn).not.toHaveBeenCalled();
      expect(seen).toEqual([JSON.stringify({ omc_shared: MCP_SHARED_PROTOCOL_VERSION, server: NAME })]);
      socket.destroy();
    });

    it('refuses a process that speaks another protocol version and names the restart command', async () => {
      const target = targetOf();
      const paths = pathsOf(target);
      await listenAt(paths.socketPath, '{"ok":false}');
      const spawn = vi.fn();

      await expect(openSharedSocket(target, { entryPath: 'unused.cjs', spawn })).rejects.toThrow(
        /speaks another version\. Run omc mcp shared restart linear\./,
      );
      expect(spawn).not.toHaveBeenCalled();
    });

    it('refuses a socket that belongs to another user', async () => {
      const target = targetOf();
      const paths = pathsOf(target);
      await listenAt(paths.socketPath, OK_REPLY);
      const spawn = vi.fn();

      await expect(
        openSharedSocket(target, { entryPath: 'unused.cjs', spawn, stat: () => ({ uid: uid + 1 }) }),
      ).rejects.toThrow(/belongs to another user/);
      expect(spawn).not.toHaveBeenCalled();
    });

    it('replaces the files of a process that is gone, then starts a new one', async () => {
      const target = targetOf();
      const paths = pathsOf(target);
      writeFileSync(paths.socketPath, '');
      socketPaths.push(paths.socketPath);
      const spawn = vi.fn((started: SharedPaths): void => {
        void listenAt(started.socketPath, OK_REPLY);
      });

      const socket = await openSharedSocket(target, { entryPath: 'unused.cjs', spawn });

      expect(spawn).toHaveBeenCalledTimes(1);
      socket.destroy();
    });

    it('refuses a parent directory that is a link before it touches any file under it', async () => {
      // A short directory of its own. A long temporary path would send the socket to /tmp/omc-<uid>, the real shared
      // directory, and this test must never replace that.
      const runtime = mkdtempSync(join('/tmp', 'omc-rt-'));
      ownDirs.push(runtime);
      vi.stubEnv('XDG_RUNTIME_DIR', runtime);
      const target = targetOf();
      const hash = sharedDefinitionHash(target.key, target.name, target.definition);
      const paths = resolveSharedPaths(hash);
      // The innermost parent: the directory of this protocol version sits in it.
      const parent = paths.parents[paths.parents.length - 1];
      expect(parent.startsWith(runtime)).toBe(true);
      const planted = join(home, 'planted');
      mkdirSync(join(planted, `v${MCP_SHARED_PROTOCOL_VERSION}`), { recursive: true, mode: 0o755 });
      chmodSync(planted, 0o755);
      // A dead process's pid file: the old flow would remove it through the link before refusing the directory.
      const pidPath = join(planted, `v${MCP_SHARED_PROTOCOL_VERSION}`, `${hash}.pid`);
      writeFileSync(pidPath, JSON.stringify({ pid: DEAD_PID }));
      mkdirSync(dirname(parent), { recursive: true, mode: 0o700 });
      rmSync(parent, { recursive: true, force: true });
      symlinkSync(planted, parent, 'dir');
      const spawn = vi.fn();

      await expect(openSharedSocket(target, { entryPath: 'unused.cjs', spawn })).rejects.toThrow(SharedMcpError);
      expect(spawn).not.toHaveBeenCalled();
      expect(existsSync(pidPath)).toBe(true);
      expect(statSync(planted).mode & 0o777).toBe(0o755);
    });

    it('does not start a second process beside a live one that does not answer', async () => {
      const target = targetOf();
      const paths = pathsOf(target);
      writeFileSync(paths.pidPath, JSON.stringify({ pid: process.pid }));
      const spawn = vi.fn();

      await expect(openSharedSocket(target, { entryPath: 'unused.cjs', spawn })).rejects.toThrow(
        /is alive but its socket does not answer/,
      );
      expect(spawn).not.toHaveBeenCalled();
    });
  });
});
