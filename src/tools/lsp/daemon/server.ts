/**
 * Server side of the shared LSP daemon. It owns one listening socket, counts attached
 * connections as leases, and stops after LSP_DAEMON_IDLE_MS with no lease.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { getCurrentProcessStartTime } from '../../python-repl/session-lock.js';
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
          (result) => {
            if (inFlight.delete(request.id)) reply({ id: request.id, result });
          },
          (error: unknown) => {
            if (inFlight.delete(request.id)) reply({ id: request.id, error: errorMessage(error) });
          },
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
  if (process.platform !== 'win32') fs.rmSync(options.socketPath, { force: true });

  const server = net.createServer(serveConnection);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  server.on('error', (error: Error) => console.error(`LSP daemon server error: ${error.message}`));
  if (process.platform !== 'win32') fs.chmodSync(options.socketPath, 0o600);

  const startTime = await getCurrentProcessStartTime();
  fs.writeFileSync(
    options.pidPath,
    JSON.stringify({ pid: process.pid, startTime, protocol: LSP_DAEMON_PROTOCOL_VERSION }),
    { mode: 0o600 },
  );

  const close = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    clearIdle();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== 'win32') fs.rmSync(options.socketPath, { force: true });
    fs.rmSync(options.pidPath, { force: true });
    await options.onExit?.();
  };

  scheduleIdle();
  return { leaseCount: () => leases.size, close };
}
