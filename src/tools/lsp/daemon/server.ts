/**
 * Server side of the shared LSP daemon. It owns one listening socket, counts attached
 * connections as leases, and stops after LSP_DAEMON_IDLE_MS with no lease.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { createHash } from 'crypto';
import { getCurrentProcessStartTime, isProcessAlive, SessionLock } from '../../python-repl/session-lock.js';
import {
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
  return error instanceof Error ? error.message : String(error);
}

/** Whether something accepts connections on socketPath. A socket that refuses or is missing is stale. */
function socketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createConnection({ path: socketPath });
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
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

/** The lock name shared by pid-file claiming and stale-pid reclamation for one pid path. */
export function pidClaimLockName(pidPath: string): string {
  return `lsp-daemon-pid-${createHash('sha256').update(pidPath).digest('hex').slice(0, 16)}`;
}

/**
 * Creates the pid file exclusively. A file left by a daemon that is no longer running (after a crash or SIGKILL) is stale: it is
 * replaced once. A file that names a live daemon fails the start.
 */
async function claimPidFile(pidPath: string, content: string): Promise<void> {
  try {
    fs.writeFileSync(pidPath, content, { mode: 0o600, flag: 'wx' });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  // Only one process may re-read, reject or replace an existing pid file at a time. Without this lock two processes
  // recovering the same stale file can each unlink it after the other has already written the live record.
  const lock = new SessionLock(pidClaimLockName(pidPath));
  await lock.acquire();
  try {
    const current = readPidRecord(pidPath);
    if (current && (await isProcessAlive(current.pid, current.startTime))) {
      throw new Error(`an LSP daemon is already running as pid ${current.pid}`);
    }
    fs.rmSync(pidPath, { force: true });
    fs.writeFileSync(pidPath, content, { mode: 0o600, flag: 'wx' });
  } finally {
    await lock.release();
  }
}

/**
 * The reply to one tool call. A result that is undefined, or that JSON cannot encode (circular, BigInt), becomes an error reply,
 * so the caller always gets exactly one answer.
 */
function encodeCallReply(id: string, outcome: { result: unknown } | { error: string }): string {
  if ('result' in outcome && outcome.result === undefined) {
    return encodeMessage({ id, error: 'LSP tool returned no result' });
  }
  try {
    return encodeMessage({ id, ...outcome });
  } catch (error) {
    return encodeMessage({ id, error: `LSP tool result cannot be encoded: ${errorMessage(error)}` });
  }
}

export async function startLspDaemonServer(options: LspDaemonServerOptions): Promise<LspDaemonServer> {
  const tools = new Map(options.tools.map((tool): [string, LspDaemonTool] => [tool.name, tool]));
  const sockets = new Set<net.Socket>();
  const leases = new Set<net.Socket>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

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
    const inFlight = new Set<string>();

    const reply = (response: LspDaemonResponse): void => {
      if (!socket.destroyed) socket.write(encodeMessage(response));
    };

    // Answers a call that is still in flight. A call cancelled earlier has left inFlight, so its late result is dropped.
    const finish = (id: string, outcome: { result: unknown } | { error: string }): void => {
      if (inFlight.delete(id) && !socket.destroyed) socket.write(encodeCallReply(id, outcome));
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
      inFlight.add(request.id);
      Promise.resolve()
        .then(() => tool.handler(request.args))
        .then(
          (result) => finish(request.id, { result }),
          (error: unknown) => finish(request.id, { error: errorMessage(error) }),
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
  await claimPidFile(
    options.pidPath,
    JSON.stringify({ pid: process.pid, startTime, protocol: LSP_DAEMON_PROTOCOL_VERSION, socketPath: options.socketPath }),
  );

  const server = net.createServer(serveConnection);
  try {
    if (process.platform !== 'win32') {
      if (await socketAnswers(options.socketPath)) {
        throw new Error(`an LSP daemon already answers at ${options.socketPath}`);
      }
      fs.rmSync(options.socketPath, { force: true });
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    if (ownsPidFile(options.pidPath)) fs.rmSync(options.pidPath, { force: true });
    throw error;
  }
  server.on('error', (error: Error) => console.error(`LSP daemon server error: ${error.message}`));
  if (process.platform !== 'win32') fs.chmodSync(options.socketPath, 0o600);

  const close = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    clearIdle();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // Only the files that this daemon wrote are removed: a daemon that replaced this one's pid file is left alone.
    if (ownsPidFile(options.pidPath)) {
      if (process.platform !== 'win32') fs.rmSync(options.socketPath, { force: true });
      fs.rmSync(options.pidPath, { force: true });
    }
    await options.onExit?.();
  };

  scheduleIdle();
  return { leaseCount: () => leases.size, close };
}
