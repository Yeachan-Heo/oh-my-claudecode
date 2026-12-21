/**
 * Wire protocol between the shared LSP daemon and its clients.
 *
 * Each message is one JSON object terminated by a newline, sent over a Unix
 * domain socket (a named pipe on Windows). A client first sends `attach`, which
 * makes its connection a lease that keeps the daemon alive. `call` runs one LSP
 * tool; `cancel` abandons one in-flight call.
 */

import { StringDecoder } from 'string_decoder';
import type { OutputContext } from '../../grouped-file-output.js';

// Version 2 added the output context of each call. A daemon of another version is not attached to.
export const LSP_DAEMON_PROTOCOL_VERSION = 2;

/** Upper bound on one message, so a broken peer cannot grow the read buffer without limit. */
export const LSP_DAEMON_MAX_LINE_LENGTH = 8 * 1024 * 1024;

export interface LspToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export type LspDaemonRequest =
  | { id: string; method: 'attach' }
  | { id: string; method: 'call'; tool: string; args: Record<string, unknown>; context: OutputContext }
  | { id: string; method: 'cancel' };

export type LspDaemonResponse = { id: string; result: unknown } | { id: string; error: string };

/** Splits a byte stream into complete lines. Multi-byte characters split across chunks are kept intact. */
export class LineReader {
  private readonly decoder = new StringDecoder('utf8');
  private buffered = '';

  push(chunk: Buffer): string[] {
    this.buffered += this.decoder.write(chunk);
    const lines: string[] = [];
    let start = 0;
    let newline = this.buffered.indexOf('\n');
    while (newline !== -1) {
      if (newline - start > LSP_DAEMON_MAX_LINE_LENGTH) {
        throw new Error(`LSP daemon message exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`);
      }
      lines.push(this.buffered.slice(start, newline));
      start = newline + 1;
      newline = this.buffered.indexOf('\n', start);
    }
    if (start > 0) this.buffered = this.buffered.slice(start);
    if (this.buffered.length > LSP_DAEMON_MAX_LINE_LENGTH) {
      throw new Error(`LSP daemon message exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`);
    }
    return lines;
  }
}

export function encodeMessage(message: LspDaemonRequest | LspDaemonResponse): string {
  return JSON.stringify(message) + '\n';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parses one line into a response, or null when it is not a well-formed response. */
export function parseResponse(line: string): LspDaemonResponse | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  const hasResult = 'result' in value;
  const hasError = 'error' in value;
  if (hasResult === hasError) return null;
  if (hasError && typeof value.error !== 'string') return null;
  return value as LspDaemonResponse;
}

/** Parses one line into a request, or null when it is not a well-formed request. */
function isOutputContext(value: unknown): value is OutputContext {
  return isRecord(value) && typeof value.cwd === 'string' && typeof value.groupedOutput === 'boolean';
}

export function parseRequest(line: string): LspDaemonRequest | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  if (value.method === 'attach' || value.method === 'cancel') return value as LspDaemonRequest;
  if (value.method === 'call' && typeof value.tool === 'string' && isRecord(value.args) && isOutputContext(value.context)) {
    return value as LspDaemonRequest;
  }
  return null;
}
