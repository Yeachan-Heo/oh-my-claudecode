/**
 * Server side of the shared LSP daemon. It owns one listening socket, counts attached
 * connections as leases, and stops after LSP_DAEMON_IDLE_MS with no lease.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { getCurrentProcessStartTime, isProcessAlive } from '../../python-repl/session-lock.js';
import { withProcessIdentityFileLock } from '../../../team/process-identity-lock.js';
import {
  LSP_DAEMON_MAX_LINE_LENGTH,
  LSP_DAEMON_PROTOCOL_VERSION,
  LineReader,
  encodeMessage,
  parseRequest,
  type LspDaemonResponse,
  type LspToolResult,
} from './protocol.js';

/** A daemon with no attached connection stops after this long. */
export const LSP_DAEMON_IDLE_MS = 30 * 60 * 1000;

export interface LspDaemonTool {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<LspToolResult>;
}

export interface LspDaemonServerOptions {
  socketPath: string;
  pidPath: string;
  tools: LspDaemonTool[];
  /** Runs once when the daemon stops, after it has stopped listening and removed its socket and pid files. */
  onExit?: () => void | Promise<void>;
}

export interface LspDaemonServer {
  /** Number of attached connections that keep the daemon alive. */
  leaseCount(): number;
  /** Stops listening, drops every connection, removes the socket and pid files, then runs onExit once. */
  close(): Promise<void>;
}

function errorMessage(error: unknown): string {
  try {
    const message = error instanceof Error ? error.message : error;
    return typeof message === 'string' ? message : String(message);
  } catch {
    return 'Unknown error';
  }
}

/** Whether something accepts connections on socketPath. A socket that refuses or is missing is stale. */
function socketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = net.createConnection({ path: socketPath });
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', (error: Error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}

/** Whether an entry exists, including a dangling symlink. */
function entryExists(entryPath: string): boolean {
  try {
    fs.lstatSync(entryPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** A staging socket pathname in the same directory that fits whenever the target path fits. */
function stagingSocketPath(socketPath: string): string {
  const dir = path.dirname(socketPath);
  const base = path.basename(socketPath);
  const length = Math.max(1, Math.min(13, base.length));
  for (let attempt = 0; attempt < 8; attempt++) {
    let name: string;
    if (length === 1) {
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
      name = alphabet[randomBytes(1)[0] % alphabet.length];
    } else {
      name = `.${randomBytes(8).toString('hex').slice(0, length - 1)}`;
    }
    if (name === base) continue;
    const candidate = path.join(dir, name);
    if (!entryExists(candidate)) return candidate;
  }
  throw new Error(`cannot choose a staging socket path for ${socketPath}`);
}

interface SocketIdentity {
  dev: number;
  ino: number;
}

function lstatIdentity(entryPath: string): SocketIdentity {
  const stat = fs.lstatSync(entryPath);
  return { dev: stat.dev, ino: stat.ino };
}

/** Removes entryPath only if it still names the inode this daemon created. */
function removeOwnedEntry(entryPath: string | undefined, identity: SocketIdentity | undefined): void {
  if (!entryPath || !identity) return;
  try {
    const stat = fs.lstatSync(entryPath);
    if (stat.dev === identity.dev && stat.ino === identity.ino) fs.rmSync(entryPath, { force: true });
  } catch {
    // Missing or replaced entries are not ours to remove.
  }
}

/** Serializes Unix startup by canonical socket directory across daemons that use different targets or pid files. */
function startupLockPath(socketPath: string): string {
  const directory = path.dirname(socketPath);
  let canonicalDirectory = path.resolve(directory);
  try {
    canonicalDirectory = fs.realpathSync(canonicalDirectory);
  } catch {
    // The directory may not exist yet; resolving its pathname still shares the lock for that target directory.
  }
  const digest = createHash('sha256').update(canonicalDirectory).digest('hex');
  return path.join(os.tmpdir(), `omc-lsp-start-${digest}`);
}

/** Whether the pid file names this process, so this daemon may remove the files of its paths. */
function ownsPidFile(pidPath: string): boolean {
  try {
    return (JSON.parse(fs.readFileSync(pidPath, 'utf8')) as { pid?: unknown }).pid === process.pid;
  } catch {
    return false;
  }
}

interface PidRecord {
  pid: number;
  startTime?: number;
}

function readPidRecord(pidPath: string): PidRecord | null {
  try {
    const value = JSON.parse(fs.readFileSync(pidPath, 'utf8')) as { pid?: unknown; startTime?: unknown };
    if (typeof value.pid !== 'number') return null;
    return { pid: value.pid, startTime: typeof value.startTime === 'number' ? value.startTime : undefined };
  } catch {
    return null;
  }
}

/**
 * Creates the pid file exclusively. A file left by a daemon that is no longer running (after a crash or SIGKILL) is stale: it is
 * replaced once. A file that names a live daemon fails the start. A short-lived process-identity lock serializes stale takeover,
 * so two processes recovering the same stale pid file cannot remove each other's claim.
 */
async function claimPidFile(pidPath: string, content: string): Promise<void> {
  await withProcessIdentityFileLock(`${pidPath}.claim`, async () => {
    try {
      fs.writeFileSync(pidPath, content, { mode: 0o600, flag: 'wx' });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stale = readPidRecord(pidPath);
    if (stale && (await isProcessAlive(stale.pid, stale.startTime))) {
      throw new Error(`an LSP daemon is already running as pid ${stale.pid}`);
    }
    fs.rmSync(pidPath, { force: true });
    fs.writeFileSync(pidPath, content, { mode: 0o600, flag: 'wx' });
  });
}

/** Encodes an error reply, replacing an oversized diagnostic with a bounded message. */
function encodeErrorReply(id: string, error: string): string {
  const line = encodeMessage({ id, error });
  if (line.length - 1 <= LSP_DAEMON_MAX_LINE_LENGTH) return line;
  return encodeMessage({ id, error: `LSP tool reply exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters` });
}

/**
 * The reply to one tool call. A result that is undefined, or that JSON cannot encode (circular, BigInt), becomes an error reply,
 * so the caller always gets exactly one answer.
 */
function encodeCallReply(id: string, outcome: { result: unknown } | { error: string }): string {
  if ('result' in outcome && outcome.result === undefined) {
    return encodeErrorReply(id, 'LSP tool returned no result');
  }
  try {
    const line = JSON.stringify({ id, ...outcome });
    if (line.length > LSP_DAEMON_MAX_LINE_LENGTH) {
      return encodeErrorReply(id, `LSP tool reply exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`);
    }
    // JSON.stringify drops function and symbol values (and objects whose toJSON returns one), leaving a reply without a result.
    if ('result' in outcome && !('result' in (JSON.parse(line) as Record<string, unknown>))) {
      throw new Error('the result is not JSON-serializable');
    }
    return line + '\n';
  } catch (error) {
    return encodeErrorReply(id, `LSP tool result cannot be encoded: ${errorMessage(error)}`);
  }
}

export async function startLspDaemonServer(options: LspDaemonServerOptions): Promise<LspDaemonServer> {
  const tools = new Map(options.tools.map((tool): [string, LspDaemonTool] => [tool.name, tool]));
  const sockets = new Set<net.Socket>();
  const leases = new Set<net.Socket>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let closePromise: Promise<void> | undefined;

  const clearIdle = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const scheduleIdle = (): void => {
    clearIdle();
    if (stopped) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      close().catch((error: unknown) => console.error(`LSP daemon stop failed: ${errorMessage(error)}`));
    }, LSP_DAEMON_IDLE_MS);
  };

  const serveConnection = (socket: net.Socket): void => {
    sockets.add(socket);
    const reader = new LineReader();
    // A cancelled invocation can leave its handler running, and a peer may reuse that id for a new call before it ends.
    // The token keeps an older invocation from completing or deleting the replacement call.
    const inFlight = new Map<string, symbol>();

    const reply = (response: LspDaemonResponse): void => {
      if (!socket.destroyed) socket.write(encodeMessage(response));
    };

    const finish = (id: string, token: symbol, outcome: { result: unknown } | { error: string }): void => {
      if (inFlight.get(id) !== token) return;
      inFlight.delete(id);
      if (!socket.destroyed) socket.write(encodeCallReply(id, outcome));
    };

    const handle = (line: string): void => {
      const request = parseRequest(line);
      if (!request) {
        socket.destroy();
        return;
      }
      if (request.method === 'attach') {
        leases.add(socket);
        clearIdle();
        reply({ id: request.id, result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION } });
        return;
      }
      if (request.method === 'cancel') {
        // The tool keeps running inside the daemon; its result is dropped because the id is no longer in flight.
        inFlight.delete(request.id);
        return;
      }
      if (!leases.has(socket)) {
        reply({ id: request.id, error: 'attach before calling a tool' });
        return;
      }
      const tool = tools.get(request.tool);
      if (!tool) {
        reply({ id: request.id, error: `Unknown LSP tool: ${request.tool}` });
        return;
      }
      const token = Symbol(request.id);
      inFlight.set(request.id, token);
      Promise.resolve()
        .then(() => tool.handler(request.args))
        .then(
          (result) => finish(request.id, token, { result }),
          (error: unknown) => finish(request.id, token, { error: errorMessage(error) }),
        );
    };

    socket.on('data', (chunk: Buffer) => {
      let lines: string[];
      try {
        lines = reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const line of lines) {
        if (socket.destroyed) break;
        handle(line);
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      inFlight.clear();
      if (leases.delete(socket) && leases.size === 0) scheduleIdle();
    });
  };

  fs.mkdirSync(path.dirname(options.pidPath), { recursive: true, mode: 0o700 });
  // The pid file is the start gate: it is claimed before anything listens. A second daemon for these paths fails here while the
  // first one runs, and never touches its socket or pid file. Clients see the pid as alive and do not start another daemon.
  const startTime = await getCurrentProcessStartTime();
  await claimPidFile(options.pidPath, JSON.stringify({ pid: process.pid, startTime, protocol: LSP_DAEMON_PROTOCOL_VERSION }));

  const server = net.createServer(serveConnection);
  const listen = (listenPath: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  let stagedSocketPath: string | undefined;
  let listenerIdentity: SocketIdentity | undefined;
  const startUnix = async (): Promise<void> => {
    if (await socketAnswers(options.socketPath)) {
      throw new Error(`an LSP daemon already answers at ${options.socketPath}`);
    }
    fs.rmSync(options.socketPath, { force: true });
    // Node unlinks the pathname passed to listen() when the server closes. Bind a private staging name and publish it
    // only after setup, so closing this listener can never remove a replacement socket that another daemon published.
    const stagingPath = stagingSocketPath(options.socketPath);
    stagedSocketPath = stagingPath;
    await listen(stagingPath);
    listenerIdentity = lstatIdentity(stagingPath);
    server.on('error', (error: Error) => console.error(`LSP daemon server error: ${error.message}`));
    fs.chmodSync(stagingPath, 0o600);
    // Keep the bound staging pathname reserved for the listener lifetime; Node unlinks this path when the server closes.
    // A hard link publishes the live listener atomically without replacing a socket another start published concurrently.
    fs.linkSync(stagingPath, options.socketPath);
  };
  try {
    if (process.platform !== 'win32') {
      await withProcessIdentityFileLock(startupLockPath(options.socketPath), startUnix);
    } else {
      await listen(options.socketPath);
      server.on('error', (error: Error) => console.error(`LSP daemon server error: ${error.message}`));
    }
  } catch (error) {
    const wasListening = server.listening;
    if (wasListening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeOwnedEntry(stagedSocketPath, listenerIdentity);
    }
    if (ownsPidFile(options.pidPath)) fs.rmSync(options.pidPath, { force: true });
    throw error;
  }

  const close = (): Promise<void> => {
    if (!closePromise) {
      stopped = true;
      closePromise = (async () => {
        clearIdle();
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        // Only the files that this daemon wrote are removed: a daemon that replaced this one's pid file is left alone.
        if (ownsPidFile(options.pidPath)) {
          if (process.platform !== 'win32') removeOwnedEntry(options.socketPath, listenerIdentity);
          fs.rmSync(options.pidPath, { force: true });
        }
        await options.onExit?.();
      })();
    }
    return closePromise;
  };

  scheduleIdle();
  return { leaseCount: () => leases.size, close };
}
