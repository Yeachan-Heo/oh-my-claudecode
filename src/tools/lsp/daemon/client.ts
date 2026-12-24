/**
 * Client side of the shared LSP daemon: one attached connection and its calls.
 */

import * as net from 'net';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import type { OutputContext } from '../../grouped-file-output.js';
import {
  LSP_DAEMON_MAX_LINE_LENGTH,
  LSP_DAEMON_PROTOCOL_VERSION,
  LineReader,
  encodeMessage,
  parseResponse,
  type LspDaemonRequest,
  type LspDaemonResponse,
  type LspToolResult,
} from './protocol.js';

/** Client-side limit for one tool call; the call is cancelled on the daemon when it expires. */
export const LSP_DAEMON_CALL_TIMEOUT_MS = 120_000;

/** How long an attach may take before the daemon counts as unavailable. */
export const ATTACH_TIMEOUT_MS = 5_000;

/** Whether LSP tools are routed through the shared daemon (OMC_LSP_DAEMON=1). */
export function isLspDaemonEnabled(): boolean {
  return process.env.OMC_LSP_DAEMON === '1';
}

/** Arguments that name a filesystem path. The client makes them absolute before sending, so the daemon's cwd is irrelevant. */
const PATH_ARGUMENTS = ['file', 'directory'];

const ATTACH_METADATA_SCHEMA = z.object({
  pid: z.number(),
  protocol: z.number(),
});

const TOOL_RESULT_SCHEMA = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  isError: z.boolean().optional(),
});

/**
 * The daemon cannot be used: it is not running, its socket refuses connections, or the connection broke.
 * Callers may fall back to the local LSP tools only when `dispatched` is false; when it is true the call was already sent
 * to the daemon and may have completed, so retrying it locally could apply a write twice.
 */
export class LspDaemonUnavailableError extends Error {
  /** Whether the call had already been sent to the daemon when the connection failed. */
  readonly dispatched: boolean;

  constructor(message: string, dispatched = false) {
    super(message);
    this.name = 'LspDaemonUnavailableError';
    this.dispatched = dispatched;
  }
}

export interface LspDaemonCallOptions {
  /** The caller's output settings: the daemon formats the result with them, and relative path arguments resolve against cwd. */
  context: OutputContext;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Settles one pending call with a response, a transport error, or a local cancellation. */
type Settle = (outcome: LspDaemonResponse | Error) => void;

function resolvePathArguments(args: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const resolved: Record<string, unknown> = { ...args };
  for (const key of PATH_ARGUMENTS) {
    const value = resolved[key];
    if (typeof value === 'string') resolved[key] = path.resolve(cwd, value);
  }
  return resolved;
}

function toError(error: unknown): Error {
  try {
    return error instanceof Error ? error : new Error(String(error));
  } catch {
    return new Error('Unknown error');
  }
}

export class LspDaemonConnection {
  readonly pid: number;
  private readonly socket: net.Socket;
  private readonly reader: LineReader;
  private readonly pending = new Map<string, Settle>();
  private closed = false;

  private constructor(socket: net.Socket, reader: LineReader, pid: number) {
    this.socket = socket;
    this.reader = reader;
    this.pid = pid;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (error: Error) =>
      this.failAll(new LspDaemonUnavailableError(`LSP daemon connection error: ${error.message}`)),
    );
    socket.on('end', () => {
      this.failAll(new LspDaemonUnavailableError('LSP daemon connection ended'));
      socket.destroy();
    });
    socket.on('close', () => this.failAll(new LspDaemonUnavailableError('LSP daemon connection closed')));
    // An idle connection must not keep an SDK process alive; call() refs it while a call is pending.
    socket.unref();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Connects to the daemon and attaches; the attached connection keeps the daemon alive until closed. */
  static attach(socketPath: string): Promise<LspDaemonConnection> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: socketPath });
      const reader = new LineReader();
      const id = randomUUID();
      // Set once the attach has settled, so the listeners that stay on the socket after a successful attach do nothing.
      let settled = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        if (deadline !== undefined) clearTimeout(deadline);
        socket.destroy();
        reject(error);
      };
      const lost = (reason: string): void => fail(new LspDaemonUnavailableError(`${reason} at ${socketPath}`));
      // A daemon that accepts the connection and never answers, or that closes it, must not hang the caller.
      deadline = setTimeout(
        () => lost(`LSP daemon did not answer the attach within ${ATTACH_TIMEOUT_MS} ms`),
        ATTACH_TIMEOUT_MS,
      );
      socket.once('error', (error: Error) => lost(`cannot reach LSP daemon: ${error.message}`));
      socket.once('close', () => lost('LSP daemon closed the connection during the attach'));
      socket.once('end', () => lost('LSP daemon ended the connection during the attach'));
      socket.once('connect', () => socket.write(encodeMessage({ id, method: 'attach' })));

      const onHandshake = (chunk: Buffer): void => {
        if (settled) return;
        let lines: string[];
        try {
          lines = reader.push(chunk);
        } catch (error) {
          fail(new LspDaemonUnavailableError(`LSP daemon sent a malformed attach response: ${toError(error).message}`));
          return;
        }
        const line = lines.shift();
        if (line === undefined) return;
        socket.removeListener('data', onHandshake);

        const response = parseResponse(line);
        if (!response || response.id !== id) {
          fail(new LspDaemonUnavailableError('LSP daemon sent an invalid attach response'));
          return;
        }
        if ('error' in response) {
          fail(new LspDaemonUnavailableError(`LSP daemon refused the attach: ${response.error}`));
          return;
        }
        const metadata = ATTACH_METADATA_SCHEMA.safeParse(response.result);
        if (!metadata.success) {
          fail(new LspDaemonUnavailableError('LSP daemon sent an invalid attach response'));
          return;
        }
        if (metadata.data.protocol !== LSP_DAEMON_PROTOCOL_VERSION) {
          fail(
            new LspDaemonUnavailableError(
              `LSP daemon speaks protocol version ${metadata.data.protocol}; expected ${LSP_DAEMON_PROTOCOL_VERSION}`,
            ),
          );
          return;
        }
        settled = true;
        if (deadline !== undefined) clearTimeout(deadline);
        const connection = new LspDaemonConnection(socket, reader, metadata.data.pid);
        resolve(connection);
        connection.handleLines(lines);
      };
      socket.on('data', onHandshake);
    });
  }

  /** Runs one LSP tool on the daemon. Rejects on a tool error, on cancel, on timeout, or when the connection is lost. */
  call(tool: string, args: Record<string, unknown>, options: LspDaemonCallOptions): Promise<LspToolResult> {
    if (this.closed) {
      return Promise.reject(new LspDaemonUnavailableError('LSP daemon connection is closed'));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`LSP call ${tool} cancelled`));
    }
    const id = randomUUID();
    const timeoutMs = options.timeoutMs ?? LSP_DAEMON_CALL_TIMEOUT_MS;
    return new Promise<LspToolResult>((resolve, reject) => {
      const { context } = options;
      let payload: string;
      try {
        const envelope = JSON.stringify({ id, method: 'call', tool, args: resolvePathArguments(args, context.cwd), context });
        if (envelope.length > LSP_DAEMON_MAX_LINE_LENGTH) {
          reject(new Error(`LSP call ${tool} exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`));
          return;
        }
        const serializedArgs = (JSON.parse(envelope) as { args?: unknown }).args;
        if (typeof serializedArgs !== 'object' || serializedArgs === null || Array.isArray(serializedArgs)) {
          reject(new Error(`LSP call ${tool} arguments must serialize to an object`));
          return;
        }
        payload = JSON.stringify({
          id,
          method: 'call',
          tool,
          args: resolvePathArguments(serializedArgs as Record<string, unknown>, context.cwd),
          context,
        });
        if (payload.length > LSP_DAEMON_MAX_LINE_LENGTH) {
          reject(new Error(`LSP call ${tool} exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`));
          return;
        }
      } catch (error) {
        reject(new Error(`LSP call ${tool} cannot be encoded: ${toError(error).message}`));
        return;
      }
      if (options.signal?.aborted) {
        reject(new Error(`LSP call ${tool} cancelled`));
        return;
      }
      const settle: Settle = (outcome) => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        this.updateSocketRef();
        if (outcome instanceof Error) {
          reject(outcome);
          return;
        }
        if ('error' in outcome) {
          reject(new Error(outcome.error));
          return;
        }
        const result = TOOL_RESULT_SCHEMA.safeParse(outcome.result);
        if (!result.success) {
          reject(new Error(`LSP daemon returned an invalid result for ${tool}`));
          return;
        }
        resolve(result.data);
      };
      // Abandons the call locally and tells the daemon to stop answering it.
      const abandon = (error: Error): void => {
        if (!this.pending.has(id)) return;
        this.send({ id, method: 'cancel' });
        settle(error);
      };
      const onAbort = (): void => abandon(new Error(`LSP call ${tool} cancelled`));
      const timer = setTimeout(
        () => abandon(new Error(`LSP call ${tool} timed out after ${timeoutMs} ms`)),
        timeoutMs,
      );

      this.pending.set(id, settle);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.updateSocketRef();
      try {
        this.writeLine(payload);
      } catch (error) {
        settle(new LspDaemonUnavailableError(`cannot send LSP call: ${toError(error).message}`, true));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.failAll(new LspDaemonUnavailableError('LSP daemon connection closed'));
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    let lines: string[];
    try {
      lines = this.reader.push(chunk);
    } catch (error) {
      this.socket.destroy();
      this.failAll(new LspDaemonUnavailableError(`LSP daemon sent a malformed message: ${toError(error).message}`));
      return;
    }
    this.handleLines(lines);
  }

  private handleLines(lines: string[]): void {
    for (const line of lines) {
      const response = parseResponse(line);
      if (!response) {
        this.socket.destroy();
        this.failAll(new LspDaemonUnavailableError('LSP daemon sent a malformed message'));
        return;
      }
      // A response for a call that was already abandoned has no pending entry and is dropped.
      this.pending.get(response.id)?.(response);
    }
  }

  private send(message: LspDaemonRequest): void {
    this.writeLine(JSON.stringify(message));
  }

  private writeLine(payload: string): void {
    this.socket.write(payload + '\n');
  }

  private updateSocketRef(): void {
    if (this.closed) return;
    if (this.pending.size > 0) this.socket.ref();
    else this.socket.unref();
  }

  private failAll(error: Error): void {
    this.closed = true;
    const settles = [...this.pending.values()];
    this.pending.clear();
    const dispatchedError = error instanceof LspDaemonUnavailableError
      ? new LspDaemonUnavailableError(error.message, true)
      : error;
    for (const settle of settles) settle(dispatchedError);
  }
}
