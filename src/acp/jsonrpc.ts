/**
 * JSON-RPC 2.0 peer over newline-delimited JSON on a byte stream (the ACP stdio transport).
 *
 * Each side numbers its own requests: this peer only assigns ids to the requests it sends, and
 * the ids of requests received from the agent are echoed back as they arrive. An incoming
 * message larger than the configured limit fails the peer with ACP_MESSAGE_TOO_LARGE.
 */
import type { Readable, Writable } from 'node:stream';

export const ACP_MESSAGE_TOO_LARGE = 'ACP_MESSAGE_TOO_LARGE';

const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

export class AcpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** The agent's JSON-RPC error code, for ACP_RPC_ERROR. */
    readonly rpcCode?: number,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

/** A handler failure that answers the request with this JSON-RPC error code (for example -32601). */
export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'JsonRpcError';
  }
}

/**
 * Limit for one incoming message, from OMC_ACP_MAX_MESSAGE_BYTES (default 64 MiB). 0 disables the limit.
 */
export function maxMessageBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OMC_ACP_MAX_MESSAGE_BYTES;
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_MESSAGE_BYTES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new AcpError('ACP_CONFIG_INVALID', `OMC_ACP_MAX_MESSAGE_BYTES must be a non-negative integer, got "${raw}"`);
  }
  return value;
}

export interface JsonRpcHandlers {
  /** Answers a request from the agent; the returned value is the result, a thrown error becomes a JSON-RPC error. */
  onRequest(method: string, params: unknown, id: number | string): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
  /** Optional: runs after fail() rejected the pending requests, when the stream becomes unusable. */
  onFatal?(error: AcpError): void;
}

interface Pending {
  method: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
}

export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private chunks: Buffer[] = [];
  private chunkBytes = 0;
  private failed: AcpError | undefined;

  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly handlers: JsonRpcHandlers,
    private readonly limit: number,
  ) {
    input.on('data', (chunk: Buffer) => this.onData(chunk));
    input.on('end', () => this.fail(new AcpError('ACP_CLOSED', 'the agent closed its output')));
    input.on('error', (error: Error) => this.fail(new AcpError('ACP_CLOSED', error.message)));
    output.on('error', (error: Error) => this.fail(new AcpError('ACP_CLOSED', error.message)));
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.failed) return Promise.reject(this.failed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.failed) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id: number | string, result: unknown): void {
    if (this.failed) return;
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    if (this.failed) return;
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  /** Rejects every pending request and ignores further input (message too large, a failed handler, or the stream ended). Safe to call more than once. */
  fail(error: AcpError): void {
    if (this.failed) return;
    this.failed = error;
    this.chunks = [];
    this.chunkBytes = 0;
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    this.handlers.onFatal?.(error);
  }

  private write(message: unknown): void {
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private onData(chunk: Buffer): void {
    if (this.failed) return;
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      const piece = chunk.subarray(start, newline === -1 ? chunk.length : newline);
      this.chunkBytes += piece.length;
      if (this.limit > 0 && this.chunkBytes > this.limit) {
        this.fail(tooLarge(this.limit));
        return;
      }
      if (newline === -1) {
        if (piece.length > 0) this.chunks.push(piece);
        return;
      }
      const line = this.chunks.length > 0 ? Buffer.concat([...this.chunks, piece]) : piece;
      this.chunks = [];
      this.chunkBytes = 0;
      if (line.length > 0) {
        // A handler that throws must not escape the stream listener: the peer fails and the host process stays alive.
        try {
          this.handleLine(line.toString('utf8'));
        } catch (error) {
          this.fail(new AcpError('ACP_PROTOCOL', `a handler of the agent message failed: ${error instanceof Error ? error.message : String(error)}`));
          return;
        }
      }
      if (this.failed) return;
      start = newline + 1;
    }
  }

  private handleLine(text: string): void {
    if (text.trim() === '') return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text) as Record<string, unknown>;
    } catch {
      this.fail(new AcpError('ACP_PROTOCOL', 'the agent sent a line that is not JSON'));
      return;
    }
    const { id, method, params } = message;
    if (typeof method === 'string' && (typeof id === 'number' || typeof id === 'string')) {
      Promise.resolve().then(() => this.handlers.onRequest(method, params, id)).then(
        (result) => this.respond(id, result),
        (error: unknown) =>
          this.respondError(
            id,
            error instanceof JsonRpcError ? error.code : -32603,
            error instanceof Error ? error.message : String(error),
          ),
      );
      return;
    }
    if (typeof method === 'string') {
      this.handlers.onNotification(method, params);
      return;
    }
    if (typeof id === 'number') {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      const error = message.error as { code?: number; message?: string } | undefined;
      if (error) {
        entry.reject(new AcpError('ACP_RPC_ERROR', `${entry.method} failed: ${error.message ?? `code ${error.code}`}`, error.code));
      } else {
        entry.resolve(message.result);
      }
    }
  }
}

function tooLarge(limit: number): AcpError {
  return new AcpError(
    ACP_MESSAGE_TOO_LARGE,
    `${ACP_MESSAGE_TOO_LARGE}: an incoming message exceeds ${limit} bytes (OMC_ACP_MAX_MESSAGE_BYTES)`,
  );
}
