/**
 * Wire protocol between the shared LSP daemon and its clients.
 *
 * Each message is one JSON object terminated by a newline, sent over a Unix
 * domain socket (a named pipe on Windows). A client first sends `attach`, which
 * makes its connection a lease that keeps the daemon alive. `call` runs one LSP
 * tool; `cancel` abandons one in-flight call.
 */

import { StringDecoder } from 'string_decoder';
import { z } from 'zod';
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

const responseSchema = z.union([
  z.object({ id: z.string(), result: z.unknown().refine((value) => value !== undefined) }).strict(),
  z.object({ id: z.string(), error: z.string() }).strict(),
]);

const requestSchema = z.union([
  z.object({ id: z.string(), method: z.literal('attach') }).strict(),
  z.object({ id: z.string(), method: z.literal('cancel') }).strict(),
  z.object({
    id: z.string(),
    method: z.literal('call'),
    tool: z.string(),
    args: z.record(z.unknown()),
    context: z.object({ groupedOutput: z.boolean(), cwd: z.string() }).strict(),
  }).strict(),
]);

/** Parses one line into a response, or null when it is not a well-formed response. */
export function parseResponse(line: string): LspDaemonResponse | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = responseSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Parses one line into a request, or null when it is not a well-formed request. */
export function parseRequest(line: string): LspDaemonRequest | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = requestSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
