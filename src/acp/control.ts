/**
 * Control socket of a running turn: one JSON line per request, one JSON line back.
 *
 *   {"op":"steer","text":"..."}  queue an instruction for the next prompt of the same session
 *   {"op":"cancel"}              cancel the turn (session/cancel)
 */
import { unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { AcpError } from './jsonrpc.js';
import { socketIsFile } from './registry.js';

export type ControlRequest = { op: 'steer'; text: string } | { op: 'cancel' };

export interface ControlHandlers {
  steer(text: string): { ok: true } | { ok: false; error: string };
  cancel(): { ok: true } | { ok: false; error: string };
}

export interface ControlServer {
  close(): Promise<void>;
}

/**
 * A socket that a live server answers on: a turn of this session is running. A named pipe whose instances are all busy (EBUSY) has a
 * live server too; a missing socket or pipe (ENOENT) or a socket file nobody listens on (ECONNREFUSED) does not.
 */
function isLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(path);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', (error) => resolve((error as NodeJS.ErrnoException).code === 'EBUSY'));
  });
}

/**
 * Listens on the socket path for one turn; the path is removed when the server closes. A socket file that a live server still answers
 * on is not taken over: the session has a running turn (ACP_SESSION_BUSY). Close destroys the connections still open, so a client that
 * sends nothing cannot hold the close.
 */
export async function listenControl(path: string, handlers: ControlHandlers): Promise<ControlServer> {
  if (await isLive(path)) throw new AcpError('ACP_SESSION_BUSY', `ACP_SESSION_BUSY: a turn is already listening on ${path}`);
  if (socketIsFile(path)) unlinkSync(path);
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      const end = buffered.indexOf('\n');
      if (end === -1) return;
      const reply = handle(buffered.slice(0, end), handlers);
      socket.end(`${JSON.stringify(reply)}\n`);
    });
    socket.on('error', () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => resolve());
  });
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          if (socketIsFile(path)) unlinkSync(path);
          resolve();
        });
        for (const socket of sockets) socket.destroy();
      }),
  };
}

function handle(line: string, handlers: ControlHandlers): { ok: boolean; error?: string } {
  let request: ControlRequest;
  try {
    request = JSON.parse(line) as ControlRequest;
  } catch {
    return { ok: false, error: 'control request is not JSON' };
  }
  if (request.op === 'steer' && typeof request.text === 'string' && request.text.trim() !== '') {
    return handlers.steer(request.text);
  }
  if (request.op === 'cancel') return handlers.cancel();
  return { ok: false, error: `unknown control request ${JSON.stringify(request).slice(0, 80)}` };
}

/** Sends one request to a running turn. A socket that is not there means no turn is running. */
export function sendControl(path: string, request: ControlRequest, sessionId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      const end = buffered.indexOf('\n');
      if (end === -1) return;
      socket.end();
      const reply = JSON.parse(buffered.slice(0, end)) as { ok: boolean; error?: string };
      if (reply.ok) resolve();
      else reject(new AcpError('ACP_CONTROL_REJECTED', reply.error ?? 'control request rejected'));
    });
    socket.on('error', () => {
      reject(new AcpError('ACP_SESSION_IDLE', `session ${sessionId} has no running turn`));
    });
    socket.on('close', () => {
      if (!buffered.includes('\n')) reject(new AcpError('ACP_SESSION_IDLE', `session ${sessionId} has no running turn`));
    });
  });
}
