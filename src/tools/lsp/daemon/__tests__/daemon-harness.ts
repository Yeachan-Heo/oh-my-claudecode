import { afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { OutputContext } from '../../../grouped-file-output.js';
import { LineReader, type LspToolResult } from '../protocol.js';
import { LspDaemonConnection } from '../client.js';
import { startLspDaemonServer, type LspDaemonServer, type LspDaemonTool } from '../server.js';
import { closeLspDaemonConnection, type LspDaemonPaths } from '../ensure.js';

export const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));

export type CallLspDaemon = (
  tool: string,
  args: Record<string, unknown>,
  context: OutputContext,
  timeoutMs?: number,
) => Promise<LspToolResult>;
export const CALLER: OutputContext = { cwd: '/work', groupedOutput: false };
const SAVED_ENV = { ...process.env };

export let scratch: string;
export const servers: LspDaemonServer[] = [];
export const connections: LspDaemonConnection[] = [];

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in SAVED_ENV)) delete process.env[key];
  }
  Object.assign(process.env, SAVED_ENV);
}

// Polls with setImmediate only, so it keeps working while setTimeout is faked.
export async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met within 5 s');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function pathsIn(name: string): LspDaemonPaths {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, socketPath: path.join(dir, 'd.sock'), pidPath: path.join(dir, 'd.pid') };
}

// A raw test server. Its connections are read (a paused socket would never see the client close) and dropped by stop(), so
// stop() does not wait for a peer that has gone away.
export async function listenWith(socketPath: string, onConnection: (socket: net.Socket) => void): Promise<() => Promise<void>> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
}

export function hoverTool(onStart?: () => void): LspDaemonTool {
  let started = false;
  return {
    name: 'lsp_hover',
    handler: async (args: Record<string, unknown>): Promise<LspToolResult> => {
      if (!started) {
        started = true;
        onStart?.();
      }
      return { content: [{ type: 'text', text: `hover ${String(args.file)}` }] };
    },
  };
}

export async function serve(paths: LspDaemonPaths, tools: LspDaemonTool[], onExit?: () => void): Promise<LspDaemonServer> {
  const server = await startLspDaemonServer({ socketPath: paths.socketPath, pidPath: paths.pidPath, tools, onExit });
  servers.push(server);
  return server;
}

export async function connect(paths: LspDaemonPaths): Promise<LspDaemonConnection> {
  const connection = await LspDaemonConnection.attach(paths.socketPath);
  connections.push(connection);
  return connection;
}

export interface RawPeer {
  socket: net.Socket;
  send(message: Record<string, unknown>): void;
  next(): Promise<Record<string, unknown>>;
}

// Speaks the wire protocol with plain JSON lines, so a test sees every line the daemon writes, including lines a client would drop.
export async function rawConnect(socketPath: string): Promise<RawPeer> {
  const socket = net.createConnection({ path: socketPath });
  socket.on('error', () => undefined);
  const reader = new LineReader();
  const lines: string[] = [];
  socket.on('data', (chunk: Buffer) => {
    lines.push(...reader.push(chunk));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  return {
    socket,
    send: (message) => {
      socket.write(JSON.stringify(message) + '\n');
    },
    next: async () => {
      await until(() => lines.length > 0);
      return JSON.parse(lines.shift() as string) as Record<string, unknown>;
    },
  };
}

export function setupDaemonTestState(): void {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-daemon-'));
  fs.chmodSync(scratch, 0o700);
  process.env.XDG_RUNTIME_DIR = scratch;
}

export async function cleanupDaemonTestState(): Promise<void> {
  vi.useRealTimers();
  vi.doUnmock('../ensure.js');
  await closeLspDaemonConnection();
  for (const connection of connections.splice(0)) connection.close();
  for (const server of servers.splice(0)) await server.close();
  restoreEnv();
  vi.resetModules();
  fs.rmSync(scratch, { recursive: true, force: true });
}

export function registerDaemonTestHooks(): void {
  beforeEach(() => {
    setupDaemonTestState();
  });
  afterEach(async () => {
    await cleanupDaemonTestState();
  });
}
